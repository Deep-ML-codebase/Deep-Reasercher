"""Local bridge to provider-owned login and compute APIs. Credentials stay on this machine."""
import importlib.metadata
import json
import os
import sys
import threading


def main():
    action, provider = sys.argv[1:]
    if provider not in ("huggingface", "modal"):
        raise ValueError("Unknown provider")
    if action == "login":
        name = "hf" if provider == "huggingface" else "modal"
        sys.argv = [name] + (["auth", "login", "--force", "--format", "agent"] if name == "hf" else ["token", "new"])
        entry = next(iter(importlib.metadata.entry_points(group="console_scripts", name=name)))
        sys.exit(entry.load()())
    if provider == "huggingface":
        from huggingface_hub import HfApi
        api = HfApi()
    else:
        import modal
    if action == "verify":
        if provider == "huggingface":
            api.whoami()
            next(iter(api.list_jobs()), None)
        else:
            next(iter(modal.Sandbox.list()), None)
        return
    if action != "run":
        raise ValueError("Unknown action")
    plan = json.loads(sys.stdin.readline())
    stopped = threading.Event()
    def watch_parent():
        os.read(sys.stdin.fileno(), 1)  # Cancel request or parent exit.
        stopped.set()
    threading.Thread(target=watch_parent, daemon=True).start()
    if stopped.is_set():
        return
    if provider == "huggingface":
        job = api.run_job(image=plan["image"], command=plan["command"], flavor=plan["hardware"],
                          attempts=1, name="deep-reasercher", timeout=plan["seconds"])
        cancel = lambda: api.cancel_job(job_id=job.id)
    else:
        image_options = {"add_python": "3.12"} if plan["image"] == "node:22-bookworm" else {}
        sandbox = modal.Sandbox.create(*plan["command"],
            image=modal.Image.from_registry(plan["image"], **image_options),
            gpu=None if plan["hardware"] == "CPU" else plan["hardware"],
            app=modal.App.lookup("deep-reasercher", create_if_missing=True), timeout=plan["seconds"])
        cancel = sandbox.terminate
    finished = threading.Event()
    def monitor():
        while not finished.wait(0.25):
            if stopped.is_set():
                cancel()
                return
    threading.Thread(target=monitor, daemon=True).start()
    try:
        if provider == "huggingface":
            for line in api.fetch_job_logs(job_id=job.id, follow=True):
                print(line, flush=True)
            stage = api.wait_for_job(job_id=job.id, timeout=plan["seconds"] + 60).status.stage
            if stage != "COMPLETED":
                raise RuntimeError("Hugging Face job ended with " + str(stage))
        else:
            for line in sandbox.stdout:
                print(line, end="", flush=True)
            sandbox.wait()
            if sandbox.returncode != 0:
                raise RuntimeError("Modal sandbox exited with code " + str(sandbox.returncode))
    except BaseException:
        try:
            cancel()
        except Exception:
            pass
        raise
    finally:
        finished.set()


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        # Provider errors may include request bodies, credentials or uploaded source.
        print("Provider request failed (" + type(exc).__name__ + ").", file=sys.stderr)
        sys.exit(1)
