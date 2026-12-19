import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { which } from './exec';
import { unknownErrorDiagnostic } from './error-diagnostic';
import type { FrozenPackageSnapshot, LifecycleTargetIdentity, RecordedOwnedActivation, SelectedLifecycleRoute, SelectedRouteDecision, TargetInstallationData } from './lifecycle-host';
import {
  exitCodeForLifecycleReport,
  parseLifecycleReport,
  createLifecycleReason,
  type LifecycleOperationOutcome,
  type LifecyclePlanOperation,
  type LifecycleReason,
  type LifecycleReport,
} from './lifecycle-report';
import { LifecycleHostPhaseError, createFrozenPackageSnapshot, createLifecyclePlanCoverage, createResolvedLifecyclePins } from './lifecycle-runtime';
import { ownedActivation, retirementTombstone } from './owned-activation';
import { bindRecordedPriorSource } from './prior-source-proof';
import { lifecycleAttemptIdForPlannedScopes, type LifecyclePlan, type PlannerHost } from './planner';
import { fingerprintTree } from './fingerprint';
import { inventoryPackageSemantics, inventoryWithoutIgnoredComponents, SemanticInventoryError, type PackageSemanticInventory } from './semantic-inventory';
import { CryptoHasher } from './runtime';
import type { FrozenSource, PluginSource } from './source';
import { readLifecycleState, type ActivationRecord, type DeploymentScopeRecord, type JournalAction, type JournalEntryRecord, type JournalState, type LifecycleAttemptRecord, type LifecycleStateV2 } from './state';
import { writeLifecycleState } from './state-write';
import { parseSerializedLifecycleOperation } from './lifecycle-operation-record';
import type { DurableLifecycleOperation } from './lifecycle-host';
import { resolveRecordedPinExecutables } from './recorded-pins';
import type { SkillNamespaceMode } from './skill-namespace';

export interface ExecuteLifecycleInput {
  readonly plan: LifecyclePlan;
  readonly hosts: readonly PlannerHost[];
  readonly now: string;
}

export interface ExecuteLifecycleResult {
  readonly report: LifecycleReport;
  readonly exitCode: ReturnType<typeof exitCodeForLifecycleReport>;
}

type FrozenPlan = Extract<LifecyclePlan, { kind: 'frozen' }>;
type OperationStep = {
  readonly outcome: LifecycleOperationOutcome;
  readonly stop: boolean;
  readonly reason: LifecycleReason | null;
};

export async function executeLifecycle(input: ExecuteLifecycleInput): Promise<ExecuteLifecycleResult> {
  switch (input.plan.kind) {
    case 'zero-write-failure':
      return finish(input.plan.report);
    case 'frozen':
      if (input.plan.requestedDryRun) {
        // Cursor's install preview is an add progress line. Sync dry-run keeps stderr empty.
        if (input.plan.report.command.name === 'add') {
          for (const row of input.plan.operations) {
            const host = input.hosts.find((candidate) => candidate.kinds.includes(row.operation.scope.target.kind));
            host?.announceDryRun?.(row.operation);
          }
        }
        return finish(input.plan.report);
      }
      return executeFrozen(input.plan, input.hosts, input.now);
    default: {
      const unreachable: never = input.plan;
      throw new Error(`unknown lifecycle plan ${String(unreachable)}`);
    }
  }
}

async function executeFrozen(
  plan: FrozenPlan,
  hosts: readonly PlannerHost[],
  now: string,
): Promise<ExecuteLifecycleResult> {
  const ledger = new Ledger(now);
  const refusal = ledger.generationRefusal(plan);
  if (refusal !== null) return refusalReport(plan, refusal);
  // Validate every retained input before the first host or ledger write, so a
  // corrupted later Source cannot leave earlier scopes partially applied.
  try {
    for (const frozen of plan.frozenSources.values()) {
      if (fingerprintTree(frozen.snapshotDir) !== frozen.snapshot.fingerprint) {
        return refusalReport(plan, createLifecycleReason('internal', 'internal.invariant', 'retained frozen source bytes drifted before apply'));
      }
    }
    for (const row of plan.operations) {
      if (row.completedRetirement === undefined) continue;
      const checked = await readbackCompletedRetirement(plan, row.operation, row.completedRetirement, hosts);
      if (checked.reason !== null) return refusalReport(plan, checked.reason, true);
    }
  } catch (error) {
    return refusalReport(plan, thrownReason(error));
  }
  const outcomes: LifecycleOperationOutcome[] = [];
  let stopped: LifecycleReason | null = null;
  for (const row of plan.operations) {
    if (stopped !== null) {
      outcomes.push(row.operation.action === 'skip' ? plannedOutcome(plan, row.operation) : notAttempted(row.operation, stopped));
      continue;
    }
    // A skip is complete at planning: no journal, staging, or native write may
    // follow from it, so its planned outcome is already the terminal truth.
    if (row.operation.action === 'retain-prior' || row.operation.action === 'not-attempted' || row.operation.action === 'skip') {
      const planned = plan.report.outcomes.find((outcome) => outcome.operationId === row.operation.operationId);
      if (planned !== undefined) {
        outcomes.push(planned);
        continue;
      }
    }
    const result = row.completedRetirement === undefined ? await runOperation(plan, row.operation, hosts, ledger)
      : await readbackCompletedRetirement(plan, row.operation, row.completedRetirement, hosts);
    outcomes.push(result.outcome);
    if (result.stop && result.reason !== null) stopped = result.reason;
  }
  return finish(parseLifecycleReport({
    schemaVersion: 1,
    command: plan.report.command,
    plan: plan.report.plan,
    outcomes,
    summary: summaryFor(outcomes),
  }));
}

async function readbackCompletedRetirement(plan: FrozenPlan, operation: LifecyclePlanOperation, proof: import('./state').TombstoneRecord, hosts: readonly PlannerHost[]): Promise<OperationStep> {
  try {
    const recorded = readLifecycleState().state.tombstones.find(row => row.id === proof.id);
    if (recorded === undefined || JSON.stringify(recorded) !== JSON.stringify(proof)
      || proof.scopeId !== operation.scope.id || proof.packageId !== operation.package || proof.nativeId !== operation.nativeId
      || proof.route.kind !== operation.route) throw new Error('completed retirement retained ownership proof changed');
    const host = hosts.find(candidate => candidate.kinds.includes(operation.scope.target.kind));
    if (host === undefined) throw new Error('completed retirement native reader is unavailable');
    const observation = await host.adapter.observeTarget(lifecycleTarget(plan, operation));
    const live = observation.installations.find(row => row.nativeId === operation.nativeId);
    if (live !== undefined && (live.presence !== 'absent' || live.activation !== 'inactive')) {
      throw new Error(`retired native identity '${operation.nativeId}' reappeared or its absence is unverified; refusing foreign mutation`);
    }
    const step = succeeded(plan, operation, false);
    return { ...step, outcome: { ...step.outcome, resourceState: 'absent', activationState: 'inactive' } };
  } catch (error) { return stop(operation, createLifecycleReason('runtime', 'runtime.operation-failed', unknownErrorDiagnostic(error))); }
}

async function runOperation(
  plan: FrozenPlan,
  operation: LifecyclePlanOperation,
  hosts: readonly PlannerHost[],
  ledger: Ledger,
): Promise<OperationStep> {
  switch (operation.action) {
    case 'install':
      return runActivation(plan, operation, hosts, ledger, 'install');
    case 'update':
      return runActivation(plan, operation, hosts, ledger, 'update');
    case 'route-migrate':
      return runActivation(plan, operation, hosts, ledger, 'route-migrate');
    case 'unchanged':
      ledger.clearPending(operation);
      return succeeded(plan, operation, false);
    case 'retire-orphan':
      return runRetire(plan, operation, hosts, ledger);
    case 'disable-nonconforming':
      return runDisable(plan, operation, hosts, ledger);
    case 'retain-prior':
    case 'not-attempted':
    case 'skip':
      return stop(operation, createLifecycleReason(
        'internal',
        'internal.invariant',
        `operation '${operation.operationId}' is not applied by this execution slice`,
      ));
    default: {
      const unreachable: never = operation.action;
      throw new Error(`unknown plan action ${String(unreachable)}`);
    }
  }
}

async function runActivation(
  plan: FrozenPlan,
  operation: LifecyclePlanOperation,
  hosts: readonly PlannerHost[],
  ledger: Ledger,
  action: 'install' | 'update' | 'route-migrate',
): Promise<OperationStep> {
  if (ledger.journalState(plan.attemptId, operation.operationId) === 'completed') return succeeded(plan, operation, false);
  const nativeId = operation.nativeId;
  if (nativeId === null) {
    return stop(operation, createLifecycleReason('internal', 'internal.invariant', `${action} '${operation.operationId}' has no native identity`));
  }
  const host = hosts.find((candidate) => candidate.kinds.includes(operation.scope.target.kind));
  if (host === undefined) {
    return stop(operation, createLifecycleReason('internal', 'internal.invariant', `${action} '${operation.package}' has no host adapter`));
  }
  let prepared: Awaited<ReturnType<typeof prepareActivation>>;
  try {
    const recorded = ledger.activation(operation.scope.id, operation.package, nativeId);
    prepared = await prepareActivation(plan, operation, host, nativeId, action, recorded?.pins ?? [], recorded, ledger.scope(operation.scope.id));
  } catch (error) {
    if (action === 'update' && error instanceof SemanticInventoryError && ledger.activation(operation.scope.id, operation.package, nativeId) !== undefined) {
      ledger.acceptJournal(plan, operation, action);
      ledger.markInstallPending(plan, operation, action);
    }
    return stop(operation, thrownReason(error));
  }
  if (prepared.kind === 'refused') return stop(operation, prepared.reason);
  try {
    ledger.acceptJournal(plan, operation, action);
  } catch (error) {
    return stop(operation, thrownReason(error));
  }
  let preparation: Parameters<PlannerHost['adapter']['cleanup']>[0] | undefined;
  let handle: Parameters<PlannerHost['adapter']['rollback']>[0] | undefined;
  let receipt: Awaited<ReturnType<PlannerHost['adapter']['apply']>> | undefined;
  let verified: ReturnType<PlannerHost['adapter']['verify']> | undefined;
  try {
    const staged = await host.adapter.stageActivation({
      selection: prepared.selection,
      snapshot: prepared.snapshot,
      pins: prepared.pins,
    });
    preparation = staged;
    const directed = await host.adapter.applyLifecycleDirectives(staged);
    preparation = directed;
    const pinned = await host.adapter.applyPins(directed);
    preparation = pinned;
    const sealed = await host.adapter.sealActivation(pinned);
    preparation = sealed;
    handle = sealed.handle;
    if (action === 'route-migrate') {
      const recorded = ledger.activation(operation.scope.id, operation.package, nativeId);
      const prior = sealed.handle.prior;
      if (recorded === undefined || recorded.ownership.kind === 'legacy-claim'
        || recorded.readbackState !== 'verified' || recorded.activationState !== 'active'
        || prior.route !== recorded.route.kind || prior.route === sealed.handle.route
        || prior.presence !== 'present' || prior.installedFingerprint !== prepared.observedPriorFingerprint
        || Object.values(prior.retention).some(row => row.state === 'missing' || row.state === 'not-observed')
        || prior.enablement !== 'enabled' || prior.activation !== 'active') {
        throw new LifecycleHostPhaseError('seal', createLifecycleReason('internal', 'internal.invariant', 'sealed prior route or installed bytes do not prove the recorded migration authority'), new Error('unproven prior route'), false);
      }
    }
    ledger.captureOperation(plan, operation, handle);
    ledger.markApplying(plan, operation);
    receipt = await host.adapter.apply(sealed);
    const observation = await host.adapter.readback(receipt.handle);
    verified = host.adapter.verify(receipt.handle, observation);
  } catch (error) {
    const reason = thrownReason(error);
    if (receipt === undefined && (ledger.journalState(plan.attemptId, operation.operationId) === 'applying'
      || (action === 'route-migrate' && handle !== undefined))
      && error instanceof LifecycleHostPhaseError && !error.mutationStarted) {
      ledger.markNotApplied(plan, operation);
      if (preparation !== undefined) await abortPreparation(host, preparation);
      return stop(operation, reason);
    }
    if (handle !== undefined && ledger.journalState(plan.attemptId, operation.operationId) === 'applying') {
      return recoverApplied(plan, operation, host, ledger, handle, reason);
    }
    if (preparation !== undefined) await abortPreparation(host, preparation);
    if (preparation === undefined && ledger.activation(operation.scope.id, operation.package, nativeId) !== undefined) {
      ledger.markInstallPending(plan, operation, action);
    }
    return stop(operation, reason);
  }
  if (receipt === undefined || verified === undefined) {
    return stop(operation, createLifecycleReason('internal', 'internal.invariant', `${action} '${operation.operationId}' produced no verified activation`));
  }
  const projected = verified.handle.projectedFingerprint;
  const installed = verified.observation.installedFingerprint;
  if (projected === null || installed === null) {
    return recoverApplied(
      plan,
      operation,
      host,
      ledger,
      verified.handle,
      createLifecycleReason('internal', 'internal.invariant', `${action} '${operation.operationId}' readback has no fingerprint`),
    );
  }
  const recorded = ledger.activation(operation.scope.id, operation.package, nativeId);
  try {
    ledger.confirmActivation(plan, operation, {
      scopeId: operation.scope.id,
      packageId: operation.package,
      nativeId,
      sourceRelativeDir: sourceRelativeDir(plan, operation),
      sourceRevision: verified.handle.sourceRevision,
      route: { kind: verified.handle.route, evidenceKey: { kind: 'capability-profile', key: verified.handle.evidenceId } },
      ownership: recorded?.ownership.kind === 'created' || recorded?.ownership.kind === 'adopted'
        ? recorded.ownership
        : {
          kind: 'created',
          proofKey: { kind: 'managed-marker', key: contentAddress(receipt.receiptId) },
          verifiedAt: ledger.timestamp(),
        },
      fingerprints: {
        source: prepared.snapshot.packageFingerprint,
        projected,
        installed,
      },
      activationState: 'active',
      readbackState: 'verified',
      pins: [...prepared.pinNames],
      ...(prepared.namespaceSkills === 'never' ? {} : { namespaceSkills: prepared.namespaceSkills }),
      activatedAt: recorded?.activatedAt ?? ledger.timestamp(),
      readbackAt: ledger.timestamp(),
      createdAt: recorded?.createdAt ?? ledger.timestamp(),
      updatedAt: ledger.timestamp(),
    });
  } catch (error) {
    return recoverApplied(plan, operation, host, ledger, verified.handle, thrownReason(error));
  }
  try {
    await host.adapter.cleanup(verified.handle, 'verified-commit');
  } catch {
    ledger.markCleanupPending(plan, operation, action);
    return pendingCleanup(operation);
  }
  ledger.markCompleted(plan, operation);
  return succeeded(plan, operation, receipt.changed, prepared.notices);
}

async function prepareActivation(
  plan: FrozenPlan,
  operation: LifecyclePlanOperation,
  host: PlannerHost,
  nativeId: string,
  action: 'install' | 'update' | 'route-migrate',
  recordedPins: readonly string[],
  recorded: ActivationRecord | undefined,
  recordedScope: DeploymentScopeRecord | undefined,
): Promise<
  | {
      readonly kind: 'ready';
      readonly selection: SelectedRouteDecision<SelectedLifecycleRoute, 'install' | 'update'>;
      readonly snapshot: FrozenPackageSnapshot & { readonly action: 'install' | 'update' | 'route-migrate' };
      readonly pins: ReturnType<typeof createResolvedLifecyclePins>;
      readonly pinNames: readonly string[];
      readonly notices: readonly string[];
      readonly namespaceSkills: SkillNamespaceMode;
      readonly observedPriorFingerprint: string | null;
    }
  | { readonly kind: 'refused'; readonly reason: LifecycleReason }
> {
  const context = plan.report.command.sourceSnapshots.find((snapshot) => snapshot.id === operation.sourceSnapshotId);
  if (context === undefined) {
    return refused(createLifecycleReason('internal', 'internal.invariant', `${action} '${operation.package}' has no frozen source snapshot`));
  }
  const frozen = operation.sourceSnapshotId === null ? undefined : plan.frozenSources.get(operation.sourceSnapshotId);
  if (frozen === undefined) return refused(createLifecycleReason('internal', 'internal.invariant', `${action} '${operation.package}' lost its retained frozen source`));
  if (frozen.snapshot.fingerprint !== context.reference.fingerprint || frozen.snapshot.revision !== context.reference.revision
    || fingerprintTree(frozen.snapshotDir) !== context.reference.fingerprint) {
    return refused(createLifecycleReason('internal', 'internal.invariant', `${action} '${operation.package}' source bytes drifted from the frozen snapshot`));
  }
  const plugin = frozen.plugins.find((candidate) => candidate.name === operation.package);
  const packageFingerprint = plugin?.contentFingerprint;
  if (plugin === undefined || packageFingerprint === undefined) {
    return refused(createLifecycleReason('internal', 'internal.invariant', `${action} '${operation.package}' is missing from the frozen source`));
  }
  const target = lifecycleTarget(plan, operation);
  const observation = await host.adapter.observeTarget(target);
  const observedPrior = observation.installations.find(row => row.nativeId === nativeId);
  const recordedRoute = recorded?.route.kind === 'managed' || recorded?.route.kind === 'native' ? recorded.route.kind : null;
  if (recordedRoute !== null && observedPrior?.observedRoute !== undefined && observedPrior.observedRoute !== recordedRoute) {
    return refused(createLifecycleReason('internal', 'internal.invariant', 'recorded route contradicts fresh observed owned route'));
  }
  if (action === 'route-migrate') {
    const prior = observedPrior;
    if (recorded === undefined || prior?.ownership.kind !== 'owned' || prior.ownership.scopeId !== operation.scope.id
      || prior.presence !== 'present' || prior.installedFingerprint === null || prior.installedFingerprint === undefined
      || prior.source?.immutableRevision !== recorded.sourceRevision || prior.source?.type !== operation.scope.source.kind
      || prior.observedRoute !== recordedRoute
      || (operation.scope.source.kind === 'git' && prior.source?.locator !== operation.scope.source.locator)) {
      return refused(createLifecycleReason('internal', 'internal.invariant', 'route migration has no native ownership/source/installed-byte proof for its recorded prior'));
    }
  }
  const version = await host.adapter.probeVersion(observation.target);
  if (version.kind !== 'detected') {
    return refused(createLifecycleReason('runtime', 'runtime.operation-failed', `${action} '${operation.package}' lost its detected target version`));
  }
  if (fingerprintTree(frozen.snapshotDir) !== context.reference.fingerprint) {
    return refused(createLifecycleReason('internal', 'internal.invariant', `${action} '${operation.package}' retained snapshot changed during target observation`));
  }
  const inventory = inventoryPackageSemantics(plugin);
  // Apply re-runs admission on the frozen bytes; ignored components must not
  // gate the route here either, exactly as at planning time.
  const ignored = host.addDisposition?.(plugin)?.ignored ?? [];
  const admissionInventory = ignored.length === 0
    ? inventory
    : inventoryWithoutIgnoredComponents(inventory, ignored.map((component) => component.component));
  const resolvedPins = resolveRecordedPinExecutables(plugin.dir, recordedPins);
  if (resolvedPins.kind === 'refused') return refused(resolvedPins.reason);
  const pins = createResolvedLifecyclePins(resolvedPins.pins);
  const pinNames = resolvedPins.pins.map((pin) => pin.server);
  const notices = resolvedPins.dropped.map((server) => `dropped pin '${server}'`);
  const effectiveNamespaceSkills: SkillNamespaceMode = plan.report.command.name === 'update'
    ? (plan.namespaceSkills ?? recorded?.namespaceSkills ?? 'never')
    : (plan.namespaceSkills ?? 'never');
  const snapshot = sealActivationSnapshot(operation, plan.attemptId, nativeId, frozen, plugin, packageFingerprint, admissionInventory, observation.target, action, effectiveNamespaceSkills);
  const observedInstallation = observation.installations.find(row => row.nativeId === nativeId);
  if (operation.scope.source.kind === 'git' && observedInstallation?.source?.locator != null
    && observedInstallation.source.locator !== operation.scope.source.locator) {
    return refused(createLifecycleReason('internal', 'internal.ambiguous-ownership', 'owned native Git origin differs from the recorded deployment Source'));
  }
  const provenanceRepair = bindRecordedPriorSource(snapshot, operation.scope, recordedScope, recorded, observedInstallation);
  if (operation.scope.source.kind === 'git' && observedInstallation?.presence === 'present' && observedInstallation.ownership.kind === 'owned'
    && (observedInstallation.source === null || observedInstallation.source.locator === null) && !provenanceRepair) {
    return refused(createLifecycleReason('internal', 'internal.invariant', 'owned Git installation has incomplete native provenance and no exact recorded prior Source proof'));
  }
  const capabilityOperation = action === 'route-migrate' ? 'update' : action;
  const planCoverage = createLifecyclePlanCoverage(observation, [{
    nativeId,
    operationId: operation.operationId,
    operation: capabilityOperation,
    mutationGroupId: operation.operationId,
    authorization: capabilityOperation === 'update' ? 'observed-owned' : 'planned-create',
  }]);
  const sourceType = operation.scope.source.kind;
  const nativeScope = await host.adapter.observeNativeMutationScope({
    targetObservation: observation,
    operation: capabilityOperation,
    packageName: plugin.name,
    nativeId,
    sourceType,
  });
  const nativeProjection = await host.adapter.observeNativeProjection({
    targetObservation: observation,
    operation: capabilityOperation,
    snapshot,
    pins,
  });
  const decision = host.adapter.decideRoute({
    target: observation.target,
    operation: capabilityOperation,
    operationId: operation.operationId,
    attemptId: plan.attemptId,
    scopeId: operation.scope.id,
    packageName: plugin.name,
    nativeId,
    version,
    sourceType,
    targetObservation: observation,
    nativeScope,
    nativeProjection,
    planCoverage,
    snapshot,
    pins,
  });
  if (decision.kind !== 'selected' || decision.operation !== capabilityOperation || decision.route !== operation.route) {
    return refused(createLifecycleReason(
      'runtime',
      'runtime.operation-failed',
      `${action} '${operation.package}' kept frozen route '${operation.route}'`,
    ));
  }
  return { kind: 'ready', selection: decision, snapshot, pins, pinNames, notices, namespaceSkills: effectiveNamespaceSkills,
    observedPriorFingerprint: observation.installations.find(row => row.nativeId === nativeId)?.installedFingerprint ?? null };
}

function sealActivationSnapshot(
  operation: LifecyclePlanOperation,
  attemptId: string,
  nativeId: string,
  frozen: FrozenSource,
  plugin: PluginSource,
  packageFingerprint: string,
  inventory: PackageSemanticInventory,
  target: LifecycleTargetIdentity,
  action: 'install' | 'update' | 'route-migrate',
  namespaceSkills: SkillNamespaceMode,
): FrozenPackageSnapshot & { readonly action: 'install' | 'update' | 'route-migrate' } {
  const relativePackagePath = plugin.relativeDir !== undefined && plugin.relativeDir.length > 0 ? plugin.relativeDir : '.';
  const snapshot = createFrozenPackageSnapshot({
    operationId: operation.operationId,
    attemptId,
    scopeId: operation.scope.id,
    target,
    action,
    packageName: plugin.name,
    nativeId,
    sourceType: operation.scope.source.kind,
    immutableRevision: frozen.snapshot.revision,
    ...(operation.scope.source.kind === 'git' ? { nativeGit: { locator: operation.scope.source.locator, resolvedRevision: frozen.snapshot.revision } } : {}),
    snapshotRoot: frozen.snapshotDir,
    packageRoot: plugin.dir,
    relativePackagePath,
    snapshotFingerprint: frozen.snapshot.fingerprint,
    packageFingerprint,
    ...(plugin.marketplace === undefined ? {} : { collectionName: plugin.marketplace }),
    ...(namespaceSkills === 'never' ? {} : { namespaceSkills }),
    inventory,
  });
  if (snapshot.action !== action) throw new Error(`frozen snapshot action '${snapshot.action}' is not ${action}`);
  return snapshot as FrozenPackageSnapshot & { readonly action: 'install' | 'update' | 'route-migrate' };
}

async function runDisable(plan: FrozenPlan, operation: LifecyclePlanOperation, hosts: readonly PlannerHost[], ledger: Ledger): Promise<OperationStep> {
  const host = hosts.find((candidate) => candidate.kinds.includes(operation.scope.target.kind));
  const reason = plan.report.outcomes.find((row) => row.operationId === operation.operationId)?.reason;
  if (host === undefined || operation.nativeId === null || reason === undefined || reason === null) {
    return stop(operation, createLifecycleReason('internal', 'internal.invariant', 'disable containment lost its adapter, identity or desired failure reason'));
  }
  let preparation: Awaited<ReturnType<PlannerHost['adapter']['prepareDisable']>> | undefined;
  let receipt: Awaited<ReturnType<PlannerHost['adapter']['disable']>> | undefined;
  try {
    const prepared = await prepareOwnedMutation(plan, operation, host, operation.nativeId, ledger, 'disable');
    if (prepared.kind === 'refused') return stop(operation, prepared.reason);
    if (prepared.selection.operation !== 'disable') throw new Error('disable containment selected the wrong operation');
    ledger.acceptJournal(plan, operation, 'disable-nonconforming');
    preparation = await host.adapter.prepareDisable({ operationId: operation.operationId, attemptId: plan.attemptId, selection: { ...prepared.selection, operation: 'disable' }, activation: prepared.activation });
    ledger.captureOperation(plan, operation, preparation.handle);
    ledger.markApplying(plan, operation);
    receipt = await host.adapter.disable(preparation);
    const observation = await host.adapter.readback(receipt.handle);
    const verified = host.adapter.verify(receipt.handle, observation);
    ledger.confirmDisable(plan, operation);
    try { await host.adapter.cleanup(verified.handle, 'verified-commit'); }
    catch { ledger.markCleanupPending(plan, operation, 'disable-nonconforming'); return pendingCleanup(operation); }
    ledger.completeContainment(plan, operation);
    return { stop: true, reason, outcome: { ...operation, result: 'failed', resourceState: 'retained', activationState: 'inactive', changed: receipt.changed, reason } };
  } catch (error) {
    const failure = thrownReason(error);
    if (receipt === undefined && error instanceof LifecycleHostPhaseError && !error.mutationStarted) {
      if (ledger.journalState(plan.attemptId, operation.operationId) !== undefined) ledger.markNotApplied(plan, operation);
      if (preparation !== undefined) await abortPreparation(host, preparation);
      return stop(operation, failure);
    }
    if (preparation !== undefined && (receipt !== undefined || ledger.journalState(plan.attemptId, operation.operationId) === 'applying')) {
      return recoverApplied(plan, operation, host, ledger, preparation.handle, failure);
    }
    return stop(operation, failure);
  }
}

async function runRetire(
  plan: FrozenPlan,
  operation: LifecyclePlanOperation,
  hosts: readonly PlannerHost[],
  ledger: Ledger,
): Promise<OperationStep> {
  if (ledger.journalState(plan.attemptId, operation.operationId) === 'completed') return retired(operation, false);
  const nativeId = operation.nativeId;
  if (nativeId === null) {
    return stop(operation, createLifecycleReason('internal', 'internal.invariant', `retirement '${operation.operationId}' has no native identity`));
  }
  const planned = plan.scopes.find((scope) => scope.scope.id === operation.scope.id);
  if (planned === undefined || planned.prune !== 'planned') {
    return stop(operation, createLifecycleReason('internal', 'internal.invariant', `retirement '${operation.package}' is blocked for this scope`));
  }
  const host = hosts.find((candidate) => candidate.kinds.includes(operation.scope.target.kind));
  if (host === undefined) {
    return stop(operation, createLifecycleReason('internal', 'internal.invariant', `retirement '${operation.package}' has no host adapter`));
  }
  let prepared: Awaited<ReturnType<typeof prepareOwnedMutation>>;
  try {
    prepared = await prepareOwnedMutation(plan, operation, host, nativeId, ledger);
  } catch (error) {
    return stop(operation, thrownReason(error));
  }
  if (prepared.kind === 'refused') return stop(operation, prepared.reason);
  if (prepared.selection.operation !== 'retire') return stop(operation, createLifecycleReason('internal', 'internal.invariant', 'retirement selected the wrong operation'));
  try {
    ledger.acceptJournal(plan, operation, 'retire-orphan');
  } catch (error) {
    return stop(operation, thrownReason(error));
  }
  let preparation: Awaited<ReturnType<PlannerHost['adapter']['prepareRetirement']>> | undefined;
  let receipt: Awaited<ReturnType<PlannerHost['adapter']['retire']>> | undefined;
  let verified: ReturnType<PlannerHost['adapter']['verify']> | undefined;
  try {
    const sealed = await host.adapter.prepareRetirement({
      operationId: operation.operationId,
      attemptId: plan.attemptId,
      action: 'retire-orphan',
      selection: { ...prepared.selection, operation: 'retire' },
      activation: prepared.activation,
    });
    preparation = sealed;
    ledger.captureOperation(plan, operation, sealed.handle);
    ledger.markPruning(plan, operation);
    receipt = await host.adapter.retire(sealed);
    const observation = await host.adapter.readback(receipt.handle);
    verified = host.adapter.verify(receipt.handle, observation);
  } catch (error) {
    const reason = thrownReason(error);
    if (receipt === undefined && ledger.journalState(plan.attemptId, operation.operationId) === 'applying'
      && error instanceof LifecycleHostPhaseError && !error.mutationStarted) {
      ledger.markNotApplied(plan, operation);
      if (preparation !== undefined) await abortPreparation(host, preparation);
      return stop(operation, reason);
    }
    if (receipt !== undefined) return recoverApplied(plan, operation, host, ledger, receipt.handle, reason);
    if (preparation !== undefined && ledger.journalState(plan.attemptId, operation.operationId) === 'applying') {
      return recoverApplied(plan, operation, host, ledger, preparation.handle, reason);
    }
    if (preparation === undefined) ledger.markNotApplied(plan, operation);
    return stop(operation, reason);
  }
  if (receipt === undefined || verified === undefined) {
    return stop(operation, createLifecycleReason('internal', 'internal.invariant', `retirement '${operation.operationId}' produced no verified removal`));
  }
  try {
    ledger.confirmRetirement(plan, operation, prepared.recorded);
  } catch (error) {
    return recoverApplied(plan, operation, host, ledger, receipt.handle, thrownReason(error));
  }
  try {
    await host.adapter.cleanup(verified.handle, 'verified-commit');
  } catch {
    ledger.markCleanupPending(plan, operation, 'retire-orphan');
    return pendingCleanup(operation);
  }
  ledger.markCompleted(plan, operation);
  return retired(operation, receipt.changed);
}

async function prepareOwnedMutation(
  plan: FrozenPlan,
  operation: LifecyclePlanOperation,
  host: PlannerHost,
  nativeId: string,
  ledger: Ledger,
  capabilityOperation: 'retire' | 'disable' = 'retire',
): Promise<
  | {
      readonly kind: 'ready';
      readonly selection: SelectedRouteDecision<SelectedLifecycleRoute, 'retire' | 'disable'>;
      readonly activation: RecordedOwnedActivation;
      readonly recorded: ActivationRecord;
    }
  | { readonly kind: 'refused'; readonly reason: LifecycleReason }
> {
  const operationLabel = capabilityOperation === 'disable' ? 'disablement' : 'retirement';
  const recorded = ledger.activation(operation.scope.id, operation.package, nativeId);
  if (recorded === undefined || recorded.route.kind === 'legacy-unverified' || recorded.ownership.kind === 'legacy-claim' || recorded.sourceRevision === undefined) {
    return refused(createLifecycleReason('internal', 'internal.invariant', `ownership of '${operation.package}' was not revalidated`));
  }
  const target = lifecycleTarget(plan, operation);
  const observation = await host.adapter.observeTarget(target);
  const installation = observation.installations.find((row) => row.nativeId === nativeId);
  if (installation?.observedRoute !== undefined && installation.observedRoute !== recorded.route.kind) {
    return refused(createLifecycleReason('internal', 'internal.invariant', `${operationLabel} recorded route contradicts fresh observed owned route`));
  }
  if (installation === undefined || installation.presence !== 'present' || installation.ownership.kind !== 'owned' || installation.ownership.scopeId !== operation.scope.id) {
    return refused(createLifecycleReason('internal', 'internal.ambiguous-ownership', `package '${nativeId}' on ${operation.scope.target.kind}/${operation.scope.target.instance} is not ownership-proven`));
  }
  const version = await host.adapter.probeVersion(observation.target);
  if (version.kind !== 'detected') {
    return refused(createLifecycleReason('runtime', 'runtime.operation-failed', `${operationLabel} '${operation.package}' lost its detected target version`));
  }
  if (recorded.fingerprints.installed !== installation.installedFingerprint) {
    return refused(createLifecycleReason('internal', 'internal.invariant', `${operationLabel} '${operation.package}' fingerprint does not match the owned install`));
  }
  const owned = ownedActivation(operation.scope, operation.scope.source, recorded, installation, observation.target);
  if (owned === null) {
    return refused(createLifecycleReason('internal', 'internal.invariant', `ownership of '${operation.package}' was not revalidated`));
  }
  const planCoverage = createLifecyclePlanCoverage(observation, [{
    nativeId,
    operationId: operation.operationId,
    operation: capabilityOperation,
    mutationGroupId: operation.operationId,
    authorization: 'observed-owned',
  }]);
  const nativeScope = await host.adapter.observeNativeMutationScope({
    targetObservation: observation,
    operation: capabilityOperation,
    packageName: owned.packageName,
    nativeId,
    sourceType: owned.sourceType,
  });
  const nativeProjection = await host.adapter.observeNativeProjection({
    targetObservation: observation,
    operation: capabilityOperation,
    operationId: operation.operationId,
    attemptId: plan.attemptId,
    activation: owned,
  });
  const decision = host.adapter.decideRoute({
    target: observation.target,
    operation: capabilityOperation,
    operationId: operation.operationId,
    attemptId: plan.attemptId,
    scopeId: operation.scope.id,
    packageName: owned.packageName,
    nativeId,
    version,
    sourceType: owned.sourceType,
    targetObservation: observation,
    nativeScope,
    nativeProjection,
    planCoverage,
    activation: owned,
  });
  if (decision.kind !== 'selected' || decision.operation !== capabilityOperation || decision.route !== operation.route) {
    return refused(createLifecycleReason('runtime', 'runtime.operation-failed', `${operationLabel} '${operation.package}' kept frozen route '${operation.route}'`));
  }
  return { kind: 'ready', selection: decision, activation: owned, recorded };
}

function lifecycleTarget(plan: FrozenPlan, operation: LifecyclePlanOperation): LifecycleTargetIdentity {
  return plan.scopes.find(row => row.scope.id === operation.scope.id)?.target
    ?? { kind: operation.scope.target.kind, instance: operation.scope.target.instance };
}

class Ledger {
  private state: LifecycleStateV2;
  private baselineGeneration: number;

  constructor(private readonly now: string) {
    const loaded = readLifecycleState();
    this.state = loaded.state;
    this.baselineGeneration = loaded.state.stateGeneration;
  }

  generationRefusal(plan: FrozenPlan): LifecycleReason | null {
    const latest = this.state.attempts.at(-1);
    if (latest?.id === plan.attemptId) return null;
    if (lifecycleAttemptIdForPlannedScopes(this.baselineGeneration, plan.scopes) === plan.attemptId) return null;
    return createLifecycleReason(
      'internal',
      'internal.invariant',
      `plan '${plan.attemptId}' does not match state generation ${this.baselineGeneration}`,
    );
  }

  acceptJournal(plan: FrozenPlan, operation: LifecyclePlanOperation, action: Extract<JournalAction, 'install' | 'update' | 'route-migrate' | 'retire-orphan' | 'disable-nonconforming'>): void {
    const entry: JournalEntryRecord = {
      operationId: operation.operationId,
      scopeId: operation.scope.id,
      packageId: operation.package,
      ...(operation.nativeId === null ? {} : { nativeId: operation.nativeId }),
      action,
      state: 'pending',
      startedAt: this.now,
      updatedAt: this.now,
    };
    const existing = this.state.attempts.find((attempt) => attempt.id === plan.attemptId);
    const journal = existing === undefined ? [entry] : [...existing.journal.filter((row) => row.operationId !== entry.operationId), entry];
    const attempt: LifecycleAttemptRecord = {
      id: plan.attemptId,
      command: plan.report.command.name,
      phase: 'accepted',
      mutationStarted: existing?.mutationStarted === true || journal.some((row) => mutationBegan(row.state)),
      // Skip-only scopes settle at planning; persisting them would create empty
      // Desired records or churn a prior scoped record that nothing touched.
      scopeIds: [...new Set([...(existing?.scopeIds ?? []), ...persistedScopes(plan).map((scope) => scope.scope.id)])],
      journal,
      startedAt: existing?.startedAt ?? this.now,
      updatedAt: this.now,
    };
    this.state = {
      ...this.state,
      scopes: this.mergedScopes(persistedScopes(plan), plan.attemptId),
      attempts: existing === undefined
        ? [...this.state.attempts, attempt]
        : this.state.attempts.map((row) => row.id === attempt.id ? attempt : row),
    };
    this.save();
  }

  timestamp(): string {
    return this.now;
  }

  journalState(attemptId: string, operationId: string): JournalState | undefined {
    return this.state.attempts.find((attempt) => attempt.id === attemptId)?.journal.find((row) => row.operationId === operationId)?.state;
  }

  activation(scopeId: string, packageId: string, nativeId: string): ActivationRecord | undefined {
    return this.state.activations.find((row) => row.scopeId === scopeId && (row.packageId === packageId || (row.ownership.kind === 'legacy-claim' && row.nativeId === nativeId)) && row.nativeId === nativeId);
  }

  scope(scopeId: string): DeploymentScopeRecord | undefined {
    return this.state.scopes.find(row => row.id === scopeId);
  }

  markApplying(plan: FrozenPlan, operation: LifecyclePlanOperation): void {
    if (operation.action === 'disable-nonconforming') this.disablePending(plan, operation, 'applying');
    this.replaceAttempt(plan, (attempt) => this.journaled(attempt, operation.operationId, 'applying', 'applying', true));
  }

  captureOperation(plan: FrozenPlan, operation: LifecyclePlanOperation, handle: DurableLifecycleOperation): void {
    const sealedOperation = parseSerializedLifecycleOperation(JSON.parse(JSON.stringify(handle)));
    this.replaceAttempt(plan, attempt => ({ ...attempt, journal: attempt.journal.map(row => row.operationId === operation.operationId ? { ...row, sealedOperation } : row) }));
  }

  /** A definitive pre-apply refusal must not authorize rollback of another writer's bytes. */
  markNotApplied(plan: FrozenPlan, operation: LifecyclePlanOperation): void {
    if (operation.action === 'disable-nonconforming') this.clearDisablePending(operation);
    this.replaceAttempt(plan, (attempt) => {
      const next = this.journaled(attempt, operation.operationId, 'not-attempted', 'failed', false);
      return { ...next, mutationStarted: next.journal.some((row) => mutationBegan(row.state)) };
    });
  }

  markPruning(plan: FrozenPlan, operation: LifecyclePlanOperation): void {
    this.replaceAttempt(plan, (attempt) => this.journaled(attempt, operation.operationId, 'applying', 'pruning', true));
  }

  confirmRetirement(plan: FrozenPlan, operation: LifecyclePlanOperation, recorded: ActivationRecord): void {
    const current = this.activation(recorded.scopeId, recorded.packageId, recorded.nativeId) ?? recorded;
    const tombstone = retirementTombstone(current, this.now);
    if (tombstone === null) throw new Error(`retirement '${operation.operationId}' cannot retain a tombstone`);
    this.state = {
      ...this.state,
      activations: this.state.activations.filter((row) => activationKey(row) !== activationKey(current)),
      tombstones: this.state.tombstones.some((row) => row.id === tombstone.id) ? this.state.tombstones : [...this.state.tombstones, tombstone],
    };
    this.replaceAttempt(plan, (attempt) => this.journaled(attempt, operation.operationId, 'readback-verified', 'pruning', true));
  }

  confirmActivation(plan: FrozenPlan, operation: LifecyclePlanOperation, activation: ActivationRecord): void {
    this.state = {
      ...this.state,
      activations: [
        ...this.state.activations.filter((row) =>
          activationKey(row) !== activationKey(activation)
          && !legacyMarketplaceAlias(row, activation)
          && !legacyBareMarketplaceAlias(row, activation)),
        activation,
      ],
    };
    this.replaceAttempt(plan, (attempt) => this.journaled(attempt, operation.operationId, 'readback-verified', 'readback', true));
  }

  clearPending(operation: LifecyclePlanOperation): void {
    let changed = false;
    const activations = this.state.activations.map((row) => {
      if (row.scopeId !== operation.scope.id || row.packageId !== operation.package || row.pending === undefined) return row;
      changed = true;
      const { pending: _pending, ...rest } = row;
      return rest;
    });
    if (!changed) return;
    this.state = { ...this.state, activations };
    this.save();
  }

  markInstallPending(plan: FrozenPlan, operation: LifecyclePlanOperation, action: 'install' | 'update' | 'route-migrate'): void {
    this.state = {
      ...this.state,
      activations: this.state.activations.map((row) => row.packageId === operation.package && row.scopeId === operation.scope.id
        ? {
          ...row,
          pending: { operation: action, phase: 'accepted', attemptId: plan.attemptId, startedAt: row.pending?.startedAt ?? this.now },
          updatedAt: this.now,
        }
        : row),
    };
    this.save();
  }

  markCleanupPending(plan: FrozenPlan, operation: LifecyclePlanOperation, action: 'install' | 'update' | 'route-migrate' | 'retire-orphan' | 'disable-nonconforming'): void {
    this.state = {
      ...this.state,
      activations: this.state.activations.map((row) => row.packageId === operation.package && row.scopeId === operation.scope.id
        ? {
          ...row,
          pending: { operation: action, phase: 'cleanup', attemptId: plan.attemptId, startedAt: this.now },
          updatedAt: this.now,
        }
        : row),
    };
    this.replaceAttempt(plan, (attempt) => this.journaled(attempt, operation.operationId, 'cleanup-pending', 'finalizing', true));
  }

  markRolledBack(plan: FrozenPlan, operation: LifecyclePlanOperation): void {
    this.adoptMovedGeneration();
    if (operation.action === 'disable-nonconforming') this.clearDisablePending(operation, true);
    this.clearPending(operation);
    this.replaceAttempt(plan, (attempt) => this.journaled(attempt, operation.operationId, 'rolled-back', 'failed', true));
  }

  markRollbackVerified(plan: FrozenPlan, operation: LifecyclePlanOperation): void {
    this.adoptMovedGeneration();
    this.state = { ...this.state, activations: this.state.activations.map(row =>
      row.scopeId === operation.scope.id && row.packageId === operation.package
        ? { ...row, pending: { operation: operation.action as NonNullable<typeof row.pending>['operation'], phase: 'cleanup', attemptId: plan.attemptId, startedAt: this.now }, readbackState: 'verified' } : row) };
    this.replaceAttempt(plan, attempt => ({ ...this.journaled(attempt, operation.operationId, 'cleanup-pending', 'finalizing', true), journal: attempt.journal.map(row => row.operationId === operation.operationId ? { ...row, state: 'cleanup-pending', settlement: 'rollback', updatedAt: this.now } : row) }));
  }

  confirmDisable(plan: FrozenPlan, operation: LifecyclePlanOperation): void {
    this.clearDisablePending(operation);
    this.state = { ...this.state, activations: this.state.activations.map((row) =>
      row.scopeId === operation.scope.id && row.packageId === operation.package
        ? { ...row, activationState: 'inactive', readbackState: 'verified', readbackAt: this.now, updatedAt: this.now } : row) };
    this.replaceAttempt(plan, (attempt) => this.journaled(attempt, operation.operationId, 'readback-verified', 'readback', true));
  }

  completeContainment(plan: FrozenPlan, operation: LifecyclePlanOperation): void {
    this.replaceAttempt(plan, (attempt) => this.journaled(attempt, operation.operationId, 'completed', 'failed', true));
  }

  markRollbackRequired(plan: FrozenPlan, operation: LifecyclePlanOperation): void {
    this.adoptMovedGeneration();
    this.retargetBareAlias(plan, operation);
    if (operation.action === 'disable-nonconforming') this.disablePending(plan, operation, 'rollback');
    this.replaceAttempt(plan, (attempt) => this.journaled(attempt, operation.operationId, 'rollback', 'recovery-required', true));
  }

  private disablePending(plan: FrozenPlan, operation: LifecyclePlanOperation, phase: 'applying' | 'rollback'): void {
    this.state = { ...this.state, activations: this.state.activations.map((row) =>
      row.scopeId === operation.scope.id && row.packageId === operation.package
        ? { ...row, pending: { operation: 'disable-nonconforming', phase, attemptId: plan.attemptId, startedAt: this.now } } : row) };
  }

  private clearDisablePending(operation: LifecyclePlanOperation, rolledBack = false): void {
    this.state = { ...this.state, activations: this.state.activations.map((row) => {
      if (row.scopeId !== operation.scope.id || row.packageId !== operation.package) return row;
      const { pending: _pending, ...prior } = row;
      return rolledBack ? { ...prior, activationState: 'nonconforming', readbackState: 'unverified' } : prior;
    }) };
  }

  markCompleted(plan: FrozenPlan, operation: LifecyclePlanOperation): void {
    const desiredPairs = plan.operations.filter((row) => row.operation.scope.id === operation.scope.id && row.operation.coverage === 'desired-pair');
    const converged = desiredPairs.every((row) =>
      row.operation.operationId === operation.operationId
      || row.operation.action === 'unchanged'
      || this.journalState(plan.attemptId, row.operation.operationId) === 'completed');
    this.state = {
      ...this.state,
      scopes: this.state.scopes.map((scope) => this.completedScope(plan, operation, scope, converged)),
    };
    this.replaceAttempt(plan, (attempt) => ({
      ...this.journaled(attempt, operation.operationId, 'completed', 'completed', true),
      completedAt: this.now,
    }));
  }

  private completedScope(plan: FrozenPlan, operation: LifecyclePlanOperation, scope: DeploymentScopeRecord, converged: boolean): DeploymentScopeRecord {
    if (scope.id !== operation.scope.id) return scope;
    if (scope.authority !== 'authoritative') return scope;
    const planned = plan.scopes.find((row) => row.scope.id === scope.id);
    if (planned?.retirementPackages !== undefined) return scope;
    if (planned?.selectorMode === 'retired') {
      // Individual verified removals do not retire the Source's authority.
      // Preserve its desired state while siblings or cleanup remain pending.
      if (this.state.activations.some(row => row.scopeId === scope.id)) return scope;
      if (plan.operations.some(row => row.operation.scope.id === scope.id
        && row.operation.operationId !== operation.operationId
        && this.journalState(plan.attemptId, row.operation.operationId) !== 'completed')) return scope;
      const { desired: _desired, lastConverged: _converged, ...kept } = scope;
      return {
        ...kept,
        lifecycle: 'retired',
        selectorMode: 'retired',
        updatedAt: this.now,
        retiredAt: this.now,
      };
    }
    if (!converged || scope.desired === undefined) return scope;
    return { ...scope, lastConverged: scope.desired, updatedAt: this.now };
  }

  private replaceAttempt(plan: FrozenPlan, update: (attempt: LifecycleAttemptRecord) => LifecycleAttemptRecord): void {
    const existing = this.state.attempts.find((attempt) => attempt.id === plan.attemptId);
    if (existing === undefined) return;
    const attempt = update(existing);
    this.state = {
      ...this.state,
      attempts: this.state.attempts.map((row) => row.id === attempt.id ? attempt : row),
    };
    this.save();
  }

  private journaled(
    attempt: LifecycleAttemptRecord,
    operationId: string,
    state: JournalState,
    phase: LifecycleAttemptRecord['phase'],
    mutationStarted: boolean,
  ): LifecycleAttemptRecord {
    return {
      ...attempt,
      phase,
      mutationStarted,
      journal: attempt.journal.map((row) => row.operationId === operationId ? { ...row, state, updatedAt: this.now } : row),
      updatedAt: this.now,
    };
  }

  private mergedScopes(plannedScopes: readonly FrozenPlan['scopes'][number][], attemptId: string): DeploymentScopeRecord[] {
    const replacements = new Map<string, DeploymentScopeRecord>();
    for (const planned of plannedScopes) {
      const next = this.recordedScope(planned, attemptId);
      if (next !== null) replacements.set(planned.scope.id, next);
    }
    const merged: DeploymentScopeRecord[] = [];
    const replaced = new Set<string>();
    for (const existing of this.state.scopes) {
      const next = replacements.get(existing.id);
      if (next === undefined) {
        merged.push(existing);
        continue;
      }
      merged.push(next);
      replaced.add(existing.id);
    }
    for (const planned of plannedScopes) {
      if (replaced.has(planned.scope.id)) continue;
      const created = replacements.get(planned.scope.id);
      if (created !== undefined) merged.push(created);
    }
    return merged;
  }

  private recordedScope(planned: FrozenPlan['scopes'][number], attemptId: string): DeploymentScopeRecord | null {
    if (planned.desired === null || planned.selectorMode === 'retired') return null;
    const existing = this.state.scopes.find((scope) => scope.id === planned.scope.id);
    if (existing !== undefined && existing.authority !== 'authoritative') return existing;
    const selectorMode = planned.selectorMode;
    const target = planned.target ?? { kind: planned.scope.target.kind, instance: planned.scope.target.instance };
    if (existing === undefined) {
      return {
        id: planned.scope.id,
        source: planned.scope.source,
        target,
        authority: 'authoritative',
        lifecycle: 'active',
        selectorMode,
        desired: planned.desired,
        lastAttemptId: attemptId,
        createdAt: this.now,
        updatedAt: this.now,
      };
    }
    return {
      ...existing,
      source: planned.scope.source,
      target,
      authority: existing.authority,
      lifecycle: 'active',
      selectorMode,
      desired: planned.desired,
      lastAttemptId: attemptId,
      createdAt: existing.createdAt,
      updatedAt: this.now,
    };
  }

  private retargetBareAlias(plan: FrozenPlan, operation: LifecyclePlanOperation): void {
    const nativeId = operation.nativeId;
    if (nativeId === null || !nativeId.includes('@')) return;
    const journal = this.state.attempts
      .find((attempt) => attempt.id === plan.attemptId)
      ?.journal.find((row) => row.operationId === operation.operationId);
    if (journal === undefined || (journal.action !== 'install' && journal.action !== 'update')) return;
    const pendingOperation = journal.action;
    let changed = false;
    const activations = this.state.activations.map((row) => {
      if (!isBareMarketplaceAlias(row, operation.scope.id, operation.package, nativeId)) return row;
      changed = true;
      return {
        ...row,
        nativeId,
        pending: {
          operation: pendingOperation,
          phase: 'rollback' as const,
          attemptId: plan.attemptId,
          startedAt: this.now,
        },
        updatedAt: this.now,
      };
    });
    if (!changed) return;
    this.state = { ...this.state, activations };
  }

  private adoptMovedGeneration(): void {
    const loaded = readLifecycleState();
    if (loaded.state.stateGeneration === this.baselineGeneration) return;
    this.state = loaded.state;
    this.baselineGeneration = loaded.state.stateGeneration;
  }

  private save(): void {
    const previous = readLifecycleState();
    if (previous.state.stateGeneration !== this.baselineGeneration) {
      throw new Error(`state generation moved from ${this.baselineGeneration} to ${previous.state.stateGeneration}`);
    }
    const stateGeneration = previous.sourceVersion === 2 ? previous.state.stateGeneration + 1 : 1;
    const next = { ...this.state, stateGeneration };
    writeLifecycleState(next, { globalPreflight: 'succeeded' });
    this.baselineGeneration = stateGeneration;
    this.state = next;
  }
}

function finish(report: LifecycleReport): ExecuteLifecycleResult {
  return { report, exitCode: exitCodeForLifecycleReport(report) };
}

function activationKey(activation: ActivationRecord): string {
  return `${activation.scopeId}\0${activation.packageId}\0${activation.nativeId}`;
}

function legacyMarketplaceAlias(row: ActivationRecord, canonical: ActivationRecord): boolean {
  if (row.scopeId !== canonical.scopeId) return false;
  if (row.route.kind !== 'legacy-unverified' || row.ownership.kind !== 'legacy-claim') return false;
  const separator = row.nativeId.indexOf('@');
  if (separator <= 0 || row.packageId !== row.nativeId) return false;
  const name = row.nativeId.slice(0, separator);
  return name === canonical.packageId && (name === canonical.nativeId || row.nativeId === canonical.nativeId);
}

function legacyBareMarketplaceAlias(row: ActivationRecord, canonical: ActivationRecord): boolean {
  return isBareMarketplaceAlias(row, canonical.scopeId, canonical.packageId, canonical.nativeId);
}

function isBareMarketplaceAlias(row: ActivationRecord, scopeId: string, packageId: string, nativeId: string): boolean {
  if (row.scopeId !== scopeId) return false;
  if (row.route.kind !== 'legacy-unverified' || row.ownership.kind !== 'legacy-claim') return false;
  if (row.packageId !== row.nativeId || row.nativeId.includes('@')) return false;
  if (packageId !== row.nativeId) return false;
  return nativeId.startsWith(`${row.nativeId}@`);
}

function sourceRelativeDir(plan: FrozenPlan, operation: LifecyclePlanOperation): string {
  const desired = plan.scopes.find((scope) => scope.scope.id === operation.scope.id)?.desired;
  return desired?.packages.find((pkg) => pkg.packageId === operation.package)?.sourceRelativeDir ?? '.';
}

function contentAddress(value: string): string {
  const hash = new CryptoHasher('sha256');
  hash.update(value);
  return `sha256:${hash.digest('hex')}`;
}

function retired(operation: LifecyclePlanOperation, changed: boolean): OperationStep {
  return {
    stop: false,
    reason: null,
    outcome: {
      ...operation,
      result: 'succeeded',
      resourceState: 'absent',
      activationState: 'inactive',
      changed,
      reason: null,
    },
  };
}

function mutationBegan(state: JournalState): boolean {
  switch (state) {
    case 'applying':
    case 'applied':
    case 'readback-verified':
    case 'rollback':
    case 'rolled-back':
    case 'cleanup-pending':
    case 'completed':
    case 'failed':
      return true;
    case 'pending':
    case 'not-attempted':
      return false;
    default: {
      const unreachable: never = state;
      throw new Error(`unknown journal state ${String(unreachable)}`);
    }
  }
}

function succeeded(
  plan: FrozenPlan,
  operation: LifecyclePlanOperation,
  changed: boolean,
  notices: readonly string[] = [],
): OperationStep {
  const ignoredComponents = plan.operations.find(row => row.operation.operationId === operation.operationId)?.ignoredComponents;
  return {
    stop: false,
    reason: null,
    outcome: {
      ...operation,
      result: 'succeeded',
      resourceState: 'present',
      activationState: 'active-conforming',
      changed,
      reason: null,
      ...(notices.length === 0 ? {} : { notices: [...notices] }),
      ...(ignoredComponents === undefined || ignoredComponents.length === 0 ? {} : { ignoredComponents: [...ignoredComponents] }),
    },
  };
}

async function recoverApplied(
  plan: FrozenPlan,
  operation: LifecyclePlanOperation,
  host: PlannerHost,
  ledger: Ledger,
  handle: Parameters<PlannerHost['adapter']['rollback']>[0],
  reason: LifecycleReason,
): Promise<OperationStep> {
  let verified = false;
  let diagnostic = '';
  try {
    try {
      await host.adapter.rollback(handle);
      const observation = await host.adapter.readback(handle);
      host.adapter.verifyRollback(handle, observation);
      verified = true;
    } catch (error) {
      diagnostic = `; rollback verification failed: ${unknownErrorDiagnostic(error)}`;
    }
    try {
      if (verified) ledger.markRollbackVerified(plan, operation);
      else ledger.markRollbackRequired(plan, operation);
    } catch (error) {
      // Never delete the only recovery snapshots if the durable receipt failed.
      verified = false;
      diagnostic += `; recovery ledger could not be persisted: ${unknownErrorDiagnostic(error)}`;
    }
    if (verified) {
      try { await host.adapter.cleanup(handle, 'verified-rollback'); ledger.markRolledBack(plan, operation); }
      catch (error) { verified = false; diagnostic += `; rollback cleanup remains pending: ${unknownErrorDiagnostic(error)}`; }
    }
  } finally {
    // Live locks must not outlive this process, even when the ledger itself is
    // malformed/unwritable. releaseRecovery retains all recovery artifacts.
    try { await host.adapter.releaseRecovery(handle); }
    catch (error) {
      verified = false;
      diagnostic += `; recovery resources could not be released: ${unknownErrorDiagnostic(error)}`;
    }
  }
  return verified ? reportedRollback(operation, reason) : pendingRecovery(operation, `; original failure: ${reason.diagnostic}${diagnostic}`);
}

async function abortPreparation(
  host: PlannerHost,
  preparation: Parameters<PlannerHost['adapter']['cleanup']>[0],
): Promise<void> {
  try {
    await host.adapter.cleanup(preparation, 'aborted-preparation');
  } catch {
    return;
  }
}

function reportedRollback(operation: LifecyclePlanOperation, reason: LifecycleReason): OperationStep {
  if (reason.category === 'readback') return pendingReadback(operation, reason);
  return mutatedFailure(operation, reason);
}

function pendingReadback(operation: LifecyclePlanOperation, reason: LifecycleReason): OperationStep {
  return {
    stop: true,
    reason,
    outcome: {
      ...operation,
      result: 'pending',
      resourceState: 'potentially-changed',
      activationState: 'unknown',
      changed: true,
      reason,
    },
  };
}

function pendingRecovery(operation: LifecyclePlanOperation, diagnostic = ''): OperationStep {
  const reason = createLifecycleReason('recovery', 'recovery.required', `rollback for '${operation.operationId}' did not verify${diagnostic}`);
  return {
    stop: true,
    reason,
    outcome: {
      ...operation,
      result: 'pending',
      resourceState: 'potentially-changed',
      activationState: 'unknown',
      changed: true,
      reason,
    },
  };
}

function mutatedFailure(operation: LifecyclePlanOperation, reason: LifecycleReason): OperationStep {
  return {
    stop: true,
    reason,
    outcome: {
      ...operation,
      result: 'failed',
      resourceState: 'potentially-changed',
      activationState: 'unknown',
      changed: true,
      reason,
    },
  };
}

function pendingCleanup(operation: LifecyclePlanOperation): OperationStep {
  const reason = createLifecycleReason('recovery', 'recovery.required', `cleanup for '${operation.operationId}' is still pending after the confirmed activation`);
  return {
    stop: true,
    reason,
    outcome: {
      ...operation,
      result: 'pending',
      resourceState: operation.action === 'disable-nonconforming' ? 'retained' : 'present',
      activationState: operation.action === 'disable-nonconforming' ? 'inactive' : 'active-conforming',
      changed: true,
      reason,
    },
  };
}

function stop(
  operation: LifecyclePlanOperation,
  reason: LifecycleReason,
): { readonly outcome: LifecycleOperationOutcome; readonly stop: boolean; readonly reason: LifecycleReason } {
  return {
    stop: true,
    reason,
    outcome: {
      ...operation,
      result: 'failed',
      resourceState: 'unknown',
      activationState: 'unknown',
      changed: false,
      reason,
    },
  };
}

function notAttempted(operation: LifecyclePlanOperation, stopped: LifecycleReason): LifecycleOperationOutcome {
  return {
    ...operation,
    result: 'not-attempted',
    resourceState: 'unknown',
    activationState: 'unknown',
    changed: false,
    reason: createLifecycleReason('internal', 'internal.invariant', `stopped after ${stopped.code}`),
  };
}

function refused(reason: LifecycleReason): { readonly kind: 'refused'; readonly reason: LifecycleReason } {
  return { kind: 'refused', reason };
}

function thrownReason(error: unknown): LifecycleReason {
  if (error instanceof LifecycleHostPhaseError) return error.reason;
  if (filesystemDenial(error)) return createLifecycleReason('runtime', 'runtime.operation-failed', unknownErrorDiagnostic(error));
  return createLifecycleReason('internal', 'internal.defect', unknownErrorDiagnostic(error));
}

function filesystemDenial(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error)) return false;
  const code = error.code;
  return code === 'EACCES' || code === 'EPERM' || code === 'EROFS' || code === 'ENOSPC';
}

function refusalReport(plan: FrozenPlan, reason: LifecycleReason, globalNotAttempted = false): ExecuteLifecycleResult {
  const normalized = (operation: LifecyclePlanOperation): LifecyclePlanOperation => globalNotAttempted && operation.action === 'retain-prior'
    ? { ...operation, action: 'not-attempted', route: 'none' } : operation;
  const operations = plan.operations.map(row => ({ ...row, operation: normalized(row.operation) }));
  const first = operations[0];
  if (first === undefined) {
    return finish(parseLifecycleReport({
      schemaVersion: 1,
      command: plan.report.command,
      plan: plan.report.plan,
      outcomes: [],
      summary: {
        result: 'incomplete',
        terminalPhase: 'apply',
        mutationStarted: false,
        changed: false,
        failureCategory: reason.category,
        reason,
        recoveryId: null,
        readbackId: null,
      },
    }));
  }
  const outcomes = globalNotAttempted
    ? operations.map(row => row.operation.action === 'skip' ? plannedOutcome(plan, row.operation) : notAttempted(row.operation, reason))
    : operations.map((row, index) => row.operation.action === 'skip' ? plannedOutcome(plan, row.operation)
      : index === 0 ? stop(row.operation, reason).outcome : notAttempted(row.operation, reason));
  return finish(parseLifecycleReport({
    schemaVersion: 1,
    command: plan.report.command,
    plan: plan.report.plan.map(normalized),
    outcomes,
    // A command-global refusal is never converged, even when every outcome is
    // a settled skip: keep the skipped pairs but fail the command summary.
    summary: {
      ...summaryFor(outcomes),
      result: 'incomplete',
      terminalPhase: globalNotAttempted ? 'preflight' : 'apply',
      reason,
      failureCategory: reason.category,
    },
  }));
}

/**
 * Scopes that still warrant durable records: a skip-only scope settles at
 * planning with no journal, so it must neither appear as attempt membership
 * nor persist an empty/churned Desired record. Intentional empty-set
 * reconciliation (retire-only scopes) keeps its non-skip operations.
 */
function persistedScopes(plan: FrozenPlan): readonly FrozenPlan['scopes'][number][] {
  return plan.scopes.filter((scope) => plan.operations.some((row) =>
    row.operation.scope.id === scope.scope.id && row.operation.action !== 'skip'));
}

/** A skip is terminal at planning; refusals elsewhere must not rewrite its settled outcome. */
function plannedOutcome(plan: FrozenPlan, operation: LifecyclePlanOperation): LifecycleOperationOutcome {
  const planned = plan.report.outcomes.find((outcome) => outcome.operationId === operation.operationId);
  if (planned !== undefined) return planned;
  return stop(operation, createLifecycleReason('internal', 'internal.invariant', `skip '${operation.operationId}' has no planned outcome`)).outcome;
}

function summaryFor(outcomes: readonly LifecycleOperationOutcome[]): LifecycleReport['summary'] {
  const failed = outcomes.find((outcome) => outcome.result !== 'succeeded' && outcome.result !== 'skipped');
  const changed = outcomes.some((outcome) => outcome.changed);
  const pending = outcomes.find((outcome) => outcome.result === 'pending');
  const readback = outcomes.find((outcome) => outcome.reason?.category === 'readback'
    || (outcome.action === 'disable-nonconforming' && outcome.changed));
  const reapplied = outcomes.some((outcome) => outcome.result === 'succeeded' && outcome.action === 'update');
  const mutationStarted = changed || pending !== undefined || reapplied;
  if (failed === undefined) {
    return {
      result: 'converged',
      terminalPhase: 'complete',
      mutationStarted,
      changed,
      failureCategory: null,
      reason: null,
      recoveryId: null,
      readbackId: null,
    };
  }
  return {
    result: 'incomplete',
    terminalPhase: readback !== undefined ? 'readback' : pending === undefined ? 'apply' : 'finalize',
    mutationStarted,
    changed,
    failureCategory: failed.reason?.category ?? 'internal',
    reason: failed.reason?.category === 'runtime' ? failed.reason : null,
    recoveryId: pending?.operationId ?? null,
    readbackId: readback?.operationId ?? null,
  };
}
