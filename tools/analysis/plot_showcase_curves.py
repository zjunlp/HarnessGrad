"""Render README training and validation PNGs from a published study directory.

Pass the directory containing training-curves.csv from the linked Hugging Face
revision, e.g. python tools/analysis/plot_showcase_curves.py RoboCasa365 RELEASE.
For PersonaMem-v2 the release also includes validation/measurements.jsonl.

For ScienceWorld, run `python tools/analysis/plot_showcase_curves.py ScienceWorld`.
Its bundled CSV preserves the display scores and gaps at 15:27 CST on November 18
(commit 326d61d9), which predates the completed November 19 release. The train
and dev columns reproduce the two original PNGs with the original plot settings.
"""

import argparse
import csv
import json
import math
from pathlib import Path
import shutil

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib.lines import Line2D
from matplotlib.ticker import MaxNLocator
from PIL import Image, ImageOps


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
    "ScienceWorld": "mean score",
    "PersonaMem-v2": "question accuracy",
    "WTM-Bench": "mean workbook score",
    "RoboCasa365": "task success rate",
}
ROUNDS = range(21)
ROOT = Path(__file__).resolve().parents[2]
SHOWCASE = ROOT / ".github/assets/showcase"
SPECIAL_MARKERS = {
    "inherited_parent": ("o", "Inherited parent"),
    "partial": ("^", "Partial measurement"),
}


def read_scienceworld_snapshot(path):
    curves = {"Training": {}, "Validation": {}}
    with path.open(newline="") as f:
        for row in csv.DictReader(f):
            key = row["method"], int(row["round"])
            if key in curves["Training"]:
                raise ValueError(f"Duplicate ScienceWorld snapshot record for {key}")
            for split, column in (("Training", "train_score"), ("Validation", "dev_score")):
                value = row[column]
                curves[split][key] = (float(value) if value else math.nan), None
    return curves


def read_release_curves(dataset, release):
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
    return curves


def read_curves(dataset, release):
    if dataset == "ScienceWorld":
        curves = read_scienceworld_snapshot(release)
    else:
        curves = read_release_curves(dataset, release)
    expected = {(method, r) for method in METHODS for r in ROUNDS}
    for split, points in curves.items():
        scores = [score for score, _ in points.values()]
        if dataset == "ScienceWorld":
            scores = [score for score in scores if not math.isnan(score)]
        if points.keys() != expected or any(not 0 <= score <= 1 for score in scores):
            raise ValueError(f"Invalid {dataset} {split} scores or round coverage")
        if not math.isfinite(points["sica_ci", 0][0]) or len({points[method, 0][0] for method in METHODS}) != 1:
            raise ValueError(f"Inconsistent {dataset} {split} shared H0")
    return curves


def score_ticks(points):
    # The shared H0 is a plotted point. Historical gaps have no score.
    scores = [score for score, _ in points.values() if math.isfinite(score)]
    low, high = min(scores), max(scores)
    span = high - low
    padding = span * .05 if span else .01
    precision = 10 ** min(-2, math.floor(math.log10(span or .1)) - 1)
    bottom = max(0, math.floor((low - padding) / precision) * precision)
    top = min(1, math.ceil((high + padding) / precision) * precision)
    regular = MaxNLocator(nbins=6, steps=[1, 2, 2.5, 5, 10]).tick_values(bottom, top)
    # Label both ends, leaving room before the nearest interior label.
    gap = (top - bottom) * .07
    return [bottom, *(t for t in regular if bottom + gap < t < top - gap), top]


def render(dataset, curves, output):
    for split, points in curves.items():
        fig, ax = plt.subplots(figsize=(11.8, 5.9))
        fig.subplots_adjust(left=.075, right=.81, top=.88, bottom=.15)
        ax.set_xlim(-.25, 20.15)
        ticks = score_ticks(points)
        ax.set_yticks(ticks)
        ax.set_ylim(ticks[0], ticks[-1])
        ax.set_xticks(ROUNDS, labels=[f"r{r}" for r in ROUNDS])
        ax.ticklabel_format(axis="y", style="plain", useOffset=False)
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
            if dataset == "ScienceWorld" and method == "sica_ci":
                name = "SICACI"
            scores = [points[method, r][0] for r in ROUNDS]
            line, = ax.plot(ROUNDS, scores, color=color, linewidth=1.55, marker="o",
                            markersize=3.4, label=name, zorder=3, clip_on=False)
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
        if dataset == "ScienceWorld":
            ax.annotate(f"H0  {h0:.4f}", xy=(20, h0), xytext=(-5, 7), textcoords="offset points",
                        ha="right", va="bottom", fontsize=9, color="#344153",
                        bbox={"facecolor": "white", "edgecolor": "none", "pad": 1})
        else:
            ax.annotate(f"H0  {h0:.4f}", xy=(1, h0), xycoords=("axes fraction", "data"),
                        xytext=(8, 0), textcoords="offset points", ha="left", va="center",
                        fontsize=9, color="#344153")
        ax.legend(handles=handles, loc="upper left", bbox_to_anchor=(1.015, 1),
                  frameon=False, fontsize=9.5, handlelength=2, labelspacing=.6, borderaxespad=0)
        path = output / f"{dataset.lower()}-{split.lower()}.png"
        fig.savefig(path, dpi=220)
        plt.close(fig)
        if dataset == "ScienceWorld" and split == "Training":
            preview = output / "experiments-preview.png"
            with Image.open(path) as source:
                ImageOps.pad(source.convert("RGB"), (540, 350),
                             method=Image.Resampling.BICUBIC, color="white").save(preview, optimize=True)
            if output.resolve() == SHOWCASE:
                shutil.copyfile(preview, ROOT / "website/public/workflows" / preview.name)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("dataset", choices=METRICS)
    parser.add_argument("release", type=Path, nargs="?",
                        help="study directory, or a ScienceWorld showcase snapshot CSV")
    parser.add_argument("--output", type=Path, default=SHOWCASE)
    args = parser.parse_args()
    if args.release is None:
        if args.dataset != "ScienceWorld":
            parser.error("this dataset requires a published study directory")
        args.release = Path(__file__).with_name("data") / "scienceworld-showcase-20261118.csv"
    args.output.mkdir(exist_ok=True, parents=True)
    with plt.rc_context({"font.family": "DejaVu Sans", "font.size": 11, "text.color": "#23344a",
                         "figure.facecolor": "white", "savefig.facecolor": "white"}):
        render(args.dataset, read_curves(args.dataset, args.release), args.output)
