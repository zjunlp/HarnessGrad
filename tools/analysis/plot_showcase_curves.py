"""Render README training and validation PNGs from a published study directory.

Pass the directory containing training-curves.csv from the linked Hugging Face
revision, e.g. python tools/analysis/plot_showcase_curves.py RoboCasa365 RELEASE.
For PersonaMem-v2 the release also includes validation/measurements.jsonl.
"""

import argparse
import csv
import json
import math
from pathlib import Path

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib.lines import Line2D
from matplotlib.ticker import FormatStrFormatter, MultipleLocator


METHODS = {
    "sica_ci": ("SICA-CI", "#3478bd"),
    "ahe": ("AHE", "#e22c27"),
    "dgm": ("DGM", "#27a536"),
    "harnessx": ("HarnessX", "#a56ac8"),
    "hyperagents": ("HyperAgents", "#ff8300"),
    "darwinx": ("DarwinX", "#27b7c2"),
    "dream_rsi": ("DREAM-RSI", "#9a5a46"),
}
METRICS = {
    "PersonaMem-v2": "question accuracy",
    "WTM-Bench": "mean workbook score",
    "RoboCasa365": "task success rate",
}
ROUNDS = range(21)
SPECIAL_MARKERS = {
    "inherited_parent": ("o", "Inherited parent"),
    "partial": ("^", "Partial measurement"),
}


def read_curves(dataset, release):
    with (release / "training-curves.csv").open(newline="") as f:
        train_rows = list(csv.DictReader(f))
    if dataset == "PersonaMem-v2":
        with (release / "validation/measurements.jsonl").open() as f:
            validation = {row["sha"]: row["correct_out_of_100"] / 100 for row in map(json.loads, f)}
        checkpoints = {}
        for method in METHODS:
            with (release / method / "curve.jsonl").open() as f:
                for row in map(json.loads, f):
                    checkpoints[method, row["round"]] = row["identity"]["harness_sha"]

    curves = {"Training": {}, "Validation": {}}
    for row in train_rows:
        method, r = row["method"], int(row["round"])
        key = method, r
        if key in curves["Training"]:
            raise ValueError(f"Duplicate training record for {key}")
        if dataset == "PersonaMem-v2":
            train = int(row["correct_out_of_100"]) / 100
            dev = validation[checkpoints[key]]
            dev_status = None
        else:
            train = float(row["score"])
            record = json.loads((release / method / "dev" / f"round-{r}.json").read_text())
            dev = record["score"]
            dev_status = record.get("measurement_status")
        curves["Training"][key] = train, row.get("measurement_status")
        curves["Validation"][key] = dev, dev_status

    expected = {(method, r) for method in METHODS for r in ROUNDS}
    for split, points in curves.items():
        if points.keys() != expected or any(not 0 <= score <= 1 for score, _ in points.values()):
            raise ValueError(f"Invalid {dataset} {split} scores or round coverage")
        if len({points[method, 0][0] for method in METHODS}) != 1:
            raise ValueError(f"Inconsistent {dataset} {split} shared H0")
    return curves


def render(dataset, curves, output):
    # Keep both splits on one scale and match the ScienceWorld showcase panels.
    peak = max(score for points in curves.values() for score, _ in points.values())
    tick = 0.1 if peak <= 0.5 else 0.2
    top = math.ceil(peak / tick) * tick
    for split, points in curves.items():
        fig, ax = plt.subplots(figsize=(11.8, 5.9))
        fig.subplots_adjust(left=.075, right=.81, top=.88, bottom=.15)
        ax.set_xlim(-.25, 20.15)
        ax.set_ylim(-top * .007, top + tick * .1)
        ax.set_xticks(ROUNDS, labels=[f"r{r}" for r in ROUNDS])
        ax.yaxis.set_major_locator(MultipleLocator(tick))
        ax.yaxis.set_major_formatter(FormatStrFormatter("%.2f"))
        ax.spines[:].set_visible(False)
        ax.grid(axis="y", color="#e2e6ec", linewidth=1)
        ax.set_axisbelow(True)
        ax.tick_params(axis="both", length=0, pad=8, labelsize=9, colors="#64748b")
        ax.set_xlabel("checkpoint round", labelpad=12, color="#364255")
        ax.set_ylabel(METRICS[dataset], labelpad=12, color="#364255")
        ax.set_title(f"{dataset} · {split}", loc="left", fontsize=16, fontweight="bold", pad=17)
        handles = []
        marked = set()
        for method, (name, color) in METHODS.items():
            scores = [points[method, r][0] for r in ROUNDS]
            line, = ax.plot(ROUNDS, scores, color=color, linewidth=1.55, marker="o",
                            markersize=3.4, label=name, zorder=3)
            handles.append(line)
            for r in ROUNDS:
                status = points[method, r][1]
                if status in SPECIAL_MARKERS:
                    marker, _ = SPECIAL_MARKERS[status]
                    ax.plot(r, scores[r], marker=marker, markersize=5, markerfacecolor="white",
                            markeredgecolor=color, zorder=4)
                    marked.add(status)
        for status, (marker, label) in SPECIAL_MARKERS.items():
            if status in marked:
                handles.append(Line2D([], [], marker=marker, color="#5c6671", linestyle="none",
                                      markerfacecolor="white", markersize=5, label=label))
        h0 = points["sica_ci", 0][0]
        ax.axhline(h0, color="#5c6671", linewidth=1, linestyle=(0, (4, 4)), zorder=1)
        ax.annotate(f"H0  {h0:.4f}", xy=(1, h0), xycoords=("axes fraction", "data"),
                    xytext=(8, 0), textcoords="offset points", ha="left", va="center",
                    fontsize=9, color="#344153")
        ax.legend(handles=handles, loc="upper left", bbox_to_anchor=(1.015, 1),
                  frameon=False, fontsize=9.5, handlelength=2, labelspacing=.6, borderaxespad=0)
        fig.savefig(output / f"{dataset.lower()}-{split.lower()}.png", dpi=220)
        plt.close(fig)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("dataset", choices=METRICS)
    parser.add_argument("release", type=Path)
    parser.add_argument("--output", type=Path,
                        default=Path(__file__).resolve().parents[2] / ".github/assets/showcase")
    args = parser.parse_args()
    args.output.mkdir(exist_ok=True, parents=True)
    with plt.rc_context({"font.family": "DejaVu Sans", "font.size": 11, "text.color": "#23344a",
                         "figure.facecolor": "white", "savefig.facecolor": "white"}):
        render(args.dataset, read_curves(args.dataset, args.release), args.output)
