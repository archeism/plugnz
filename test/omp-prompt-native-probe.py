"""OMP 18.8.7 or 19.7.0 managed installation, real built-in read and loopback completions.
From the PlugNZ root with bun, omp and a loopback-only network namespace:
unshare --net bash -c 'ip link set lo up && python3 test/omp-prompt-native-probe.py /path/to/new-evidence rpc'
Modes: rpc, print, steer, batch. Append --control to omit plugin installation.
"""
import argparse, http.server, json, os, resource, shutil, signal, socket, subprocess, tempfile, threading, time
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument("out", type=Path)
parser.add_argument("mode", choices=["rpc", "print", "steer", "batch"])
parser.add_argument("--control", action="store_true")
args = parser.parse_args()
out = args.out.resolve()
out.mkdir(mode=0o700, parents=True, exist_ok=False)
if any(name != "lo" for _, name in socket.if_nameindex()):
    raise SystemExit("Run in a disposable network namespace with only loopback")
is_rpc = args.mode != "print"
queue = ["Steer zero", "Steer one"] if args.mode in ("steer", "batch") else []
prompts = ["Check my tracker.\n谢谢 ✈️"]
if is_rpc:
    prompts += ["Check @fixture.txt now. ", prompts[0]]

def save(name, value):
    (out / name).write_text(json.dumps(value, indent=2) + "\n")

pkg = out / "source"
pkg.mkdir()
command = [shutil.which("bun"), "${PLUGIN_ROOT}/emit.mjs"]
(pkg / "plugnz.hooks.json").write_text(json.dumps({"version": 2, "hooks": {
    event: [{"command": command, "requires": {} if event == "turn.stop" else {"context": True}}]
    for event in ("session.start", "prompt.submit", "turn.stop")
}}))
(pkg / "emit.mjs").write_text(r"""import {appendFileSync,readFileSync} from "node:fs";
import {randomUUID} from "node:crypto";
const input = JSON.parse(readFileSync(0, "utf-8"));
const context = input.event === "turn.stop" ? undefined : input.event + "-" + randomUUID();
appendFileSync(process.env.EVIDENCE + "/hooks.jsonl", JSON.stringify({input, context}) + "\n");
console.log(JSON.stringify({context}));
""")
(out / "provider.mjs").write_text("""export default function(pi) {
  pi.registerProvider("context-probe", {
    baseUrl: process.env.PROBE_ORIGIN + "/v1", api: "openai-completions", apiKey: "LOCAL_ONLY",
    models: [{ id: "probe-model", name: "Synthetic probe", api: "openai-completions", reasoning: false,
      input: ["text"], contextWindow: 32768, maxTokens: 512, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
  });
}
""")


requests = []
queued = threading.Event()

def send(**request):
    proc.stdin.write((json.dumps(request) + "\n").encode())
    proc.stdin.flush()

class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *unused): pass
    def do_POST(self):
        size = int(self.headers["content-length"])
        if self.path != "/v1/chat/completions" or size > 1024 * 1024 or len(requests) >= 6:
            return self.send_error(400)
        body = json.loads(self.rfile.read(size))
        assert body["model"] == "probe-model"
        requests.append([m for m in body["messages"] if m["role"] != "system"])
        first = len(requests) == 1
        if first and queue:
            send(id="mode", type="set_steering_mode", mode="all" if args.mode == "batch" else "one-at-a-time")
            for i, message in enumerate(queue):
                send(id=f"steer{i}", type="steer", message=message)
            assert queued.wait(10)
        self.send_response(200)
        self.send_header("Content-type", "text/event-stream")
        self.send_header("Connection", "close")
        self.end_headers()
        call = {"index": 0, "id": "call_read", "type": "function",
                "function": {"name": "read", "arguments": json.dumps({"path": "fixture.txt"})}}
        delta = {"tool_calls": [call]} if first else {"content": "OK"}
        for chunk, finish in [({"role": "assistant"}, None), (delta, None), ({}, "tool_calls" if first else "stop")]:
            obj = {"id": "chatcmpl-probe-" + str(len(requests)), "object": "chat.completion.chunk", "created": 1,
                   "model": "probe-model", "choices": [{"index": 0, "delta": chunk, "finish_reason": finish}]}
            self.wfile.write(("data: " + json.dumps(obj) + "\n\n").encode())
        self.wfile.write(b"data: [DONE]\n\n")
        self.wfile.flush()

def timeout(*unused):
    raise TimeoutError("OMP did not settle")

with tempfile.TemporaryDirectory(dir="/var/tmp") as tmp, (out / "stderr.txt").open("w") as err, \
     http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
    home = Path(tmp)
    work, agent = home / "work", home / ".omp" / "agent"
    work.mkdir()
    for directory in work.parents:
        assert not (directory / "AGENTS.md").exists(), "Adjacent instructions would affect the test"
    agent.mkdir(parents=True)
    (work / "fixture.txt").write_text("READ_OK")
    config = agent / "config.yml"
    config.write_text("advisor:\n  enabled: false\nretry:\n  modelFallback: false\n  usageAwareFallback: false\ncompaction:\n  enabled: false\n")
    env = dict(HOME=tmp, OPEN_PLUGIN_HOME=tmp, OPEN_PLUGIN_OMP_ROOT=str(home / ".omp"), PI_CONFIG_DIR=".omp",
               PATH=os.environ["PATH"], TERM="dumb", NO_COLOR="1",
               PI_OFFLINE="1", LANG="C.UTF-8", PI_CONFIG_FILES=str(config), EVIDENCE=str(out),
               PROBE_ORIGIN=f"http://127.0.0.1:{server.server_port}")
    cmd = ["omp", "--cwd", str(work), "--model", "context-probe/probe-model", "--thinking", "off", "--mode",
           "rpc" if is_rpc else "json", "--tools", "read", "--no-lsp", "--no-pty",
           "--extension", str(out / "provider.mjs"), "--no-skills", "--no-rules", "--no-title", "--no-session"]
    if not args.control:
        source = home / "plugins-source"
        plugin = source / "plugins" / "prompt-parity"
        shutil.copytree(pkg, plugin)
        (plugin / "plugin.json").write_text(json.dumps({
            "name": "prompt-parity", "version": "1.0.0", "description": "Local prompt parity fixture",
        }))
        (source / "marketplace.json").write_text(json.dumps({
            "name": "fixture", "plugins": [{"name": "prompt-parity", "source": "./plugins/prompt-parity"}],
        }))
        install = subprocess.run(["bun", str(Path("bin/plugnz.mjs").resolve()), "install", str(source),
                                  "--target", "omp", "--json"], env=env, cwd=work, capture_output=True, timeout=40)
        (out / "install.txt").write_bytes(install.stdout + install.stderr)
        install.check_returncode()
        receipt = json.loads(install.stdout)
        assert receipt["summary"]["result"] == "converged"
        assert receipt["outcomes"][0]["activationState"] == "active-conforming"
        assert receipt["verification"]["operations"][0]["registration"] == "verified"
    # The only explicit extension is the simulated provider. OMP discovers
    # the installed hook package through its own managed plugin loader.
    if not is_rpc:
        cmd.extend(["--max-time", "20s", "--print", prompts[0]])
    threading.Thread(target=server.serve_forever, daemon=True).start()
    signal.signal(signal.SIGALRM, timeout)
    before = resource.getrusage(resource.RUSAGE_CHILDREN)
    start = time.monotonic()
    proc = subprocess.Popen(cmd, cwd=work, env=env, stdout=subprocess.PIPE,
                            stdin=subprocess.PIPE if is_rpc else subprocess.DEVNULL, stderr=err, start_new_session=True)
    signal.alarm(35)
    try:
        if is_rpc:
            for index, prompt in enumerate(prompts):
                send(id=str(index), type="prompt", message=prompt)
                for line in proc.stdout:
                    obj = json.loads(line)
                    if obj["type"] == "response":
                        assert obj["success"], obj
                        if obj.get("id") == "steer1":
                            queued.set()
                    if obj["type"] == "prompt_result" and obj["id"] == str(index):
                        assert obj["agentInvoked"] and obj["status"] == "completed", obj
                        break
                else:
                    raise RuntimeError("OMP ended before the prompt settled")
            proc.stdin.close()
        proc.stdout.read()
        assert proc.wait() == 0
    finally:
        signal.alarm(0)
        if proc.poll() is None:
            os.killpg(proc.pid, signal.SIGKILL)
            proc.wait()
        elapsed = time.monotonic() - start
        ru = resource.getrusage(resource.RUSAGE_CHILDREN)
        server.shutdown()
        save("requests.json", requests)
        save("resources.json", dict(wallSeconds=elapsed, childCpuSeconds=ru.ru_utime + ru.ru_stime - before.ru_utime - before.ru_stime,
                                    maxChildRSSKiB=ru.ru_maxrss, inference="loopback fixture, no real model"))

extra = ["\n\n".join(queue)] if args.mode == "batch" else queue
expected = prompts[:1] + extra + prompts[1:]
assert len(requests) == len(prompts) + max(1, len(extra))
assert any(m.get("role") == "tool" and "READ_OK" in str(m) for m in requests[1])
if args.control:
    assert not (out / "hooks.jsonl").exists()
else:
    hooks = [json.loads(x) for x in (out / "hooks.jsonl").read_text().splitlines()]
    assert [h["input"]["event"] for h in hooks] == [
        "session.start", *(["prompt.submit"] * len(extra)), *(["prompt.submit", "turn.stop"] * len(prompts))]
    assert all(not h["input"]["stop"]["active"] for h in hooks if h["input"]["event"] == "turn.stop")
    assert all(h["input"]["cwd"] == str(work) and h["input"]["sessionId"] for h in hooks)
    assert len({h["input"]["sessionId"] for h in hooks}) == 1
    assert hooks[0]["context"] in str(requests[0])
    hints = [h for h in hooks if h["input"]["event"] == "prompt.submit"]
    assert [h["input"]["prompt"] for h in hints] == expected
    for pos, hint in enumerate(hints):
        which = [i for i, messages in enumerate(requests) if hint["context"] in str(messages)]
        assert which == [pos if queue or not pos else pos + 1], which
print("PASS", args.mode, "control" if args.control else "candidate", len(requests), "requests")
