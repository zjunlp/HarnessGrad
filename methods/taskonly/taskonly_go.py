"""Launch the public driver with scoped training-trial dispatch."""
import argparse
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
if __package__ in (None, ""):
    sys.path.insert(0, str(ROOT))


def main():
    from methods.taskonly import task_dispatch_v2, wire
    import driver
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--plan", action="store_true")
    parser.add_argument("args", nargs=argparse.REMAINDER)
    args = parser.parse_args()
    if args.plan:
        print(f"entry={ROOT / 'driver.py'}\nprotocol={wire.VERSION}\nscope=train")
        return 0
    if not task_dispatch_v2._workers():
        parser.error("configure HG_TASK_WORKERS before starting")
    wire.key()
    sys.argv = [str(ROOT / "driver.py"), *(args.args[1:] if args.args[:1] == ["--"] else args.args)]
    return driver.main(train_measurement_factory=task_dispatch_v2.bind_train)


if __name__ == "__main__":
    raise SystemExit(main())
