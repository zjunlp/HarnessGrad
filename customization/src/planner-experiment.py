#!/usr/bin/python3 -B
"""Build a plan offline. Only Pi's explicit run_experiment submission can execute it."""

import json
import sys
from pathlib import Path


class Plan:
    def __init__(self):
        self.steps = []

    def add(self, tool, args=None, *, save_as=None):
        step = {"tool": tool, "args": {} if args is None else args}
        if save_as is not None:
            step["saveAs"] = save_as
        self.steps.append(step)
        return self

    def emit(self, file=sys.stdout):
        json.dump({"steps": self.steps}, file, ensure_ascii=False, allow_nan=False)
        print(file=file)

    def write(self, path):
        with open(path, "w", encoding="utf-8") as stream:
            self.emit(stream)


if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser(description="Emit a run_experiment plan to stdout")
    parser.add_argument("pairs", metavar="TOOL JSON", nargs="+", help="repeat TOOL JSON, or TOOL @args.json")
    args = parser.parse_args().pairs
    if len(args) % 2:
        parser.error("expected TOOL JSON pairs")
    plan = Plan()
    for tool, raw in zip(args[::2], args[1::2]):
        value = Path(raw[1:]).read_text(encoding="utf-8") if raw.startswith("@") else raw
        plan.add(tool, json.loads(value))
    plan.emit()
