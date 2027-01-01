"""A hard limit on a checker's own run time. A hook that runs past the host's timeout does not
block the call, so a checker that is still working at the limit answers itself: with its denial
when the command could concern what the gate guards, else with nothing."""
import json
import os
import signal

SECONDS = 4.0
WHY = ("the command is too large to analyse in time; run the guarded step as its own short command")


def deny_json(gate):
    return json.dumps({"hookSpecificOutput": {
        "hookEventName": "PreToolUse", "permissionDecision": "deny",
        "permissionDecisionReason": f"{gate} (too-large): {WHY}."}}) + "\n"


def arm(concerns, answer):
    """concerns() -> bool; answer: the text to write to stdout when it is True. The process
    exits from the signal handler, so no `except` in the checker can swallow the limit."""
    def expire(*_args):
        try:
            if concerns():
                os.write(1, answer.encode())
        finally:
            os._exit(0)
    try:
        asked = float(os.environ.get("CLAUDE_GATE_DEADLINE") or SECONDS)
    except ValueError:
        asked = SECONDS
    try:
        signal.signal(signal.SIGALRM, expire)
        # The variable can only shorten the limit (the tests use it).
        signal.setitimer(signal.ITIMER_REAL, asked if 0 < asked < SECONDS else SECONDS)
    except (ValueError, OSError, AttributeError):
        pass
