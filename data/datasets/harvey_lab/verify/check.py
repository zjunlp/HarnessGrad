from pathlib import Path


def check(case, tools):
    n = len(case["criteria"])
    if not tools.output_files():
        return 0.0, {"passed": 0, "total": n}
    scoring = tools.office()

    # Never allow fallback SDK calls or fuzzy substitution of an unrelated deliverable.
    def exact(names, actual, output_dir):
        return {name: name for name in names}

    scoring._match_deliverables = exact
    template = Path("_harvey_prompt.txt").read_text()

    class Broker:
        def evaluate_from_file(self, prompt_name, variables):
            content = variables["agent_output"]
            if "(File not found:" in content:
                return {"verdict": "fail"}
            if "(error reading " in content:
                raise RuntimeError("Harvey document extraction failed")
            result = tools.complete(template.format(**variables))
            if str(result.get("verdict")).lower() not in ("pass", "fail"):
                raise ValueError("invalid rubric verdict")
            return result

    result = scoring.score_rubric(case["criteria"], Path.cwd(), Broker(), case["title"], parallel=1)
    if len(result.criteria_results) != n:
        raise ValueError("incomplete criterion roster")
    passed = sum(c["verdict"] == "pass" for c in result.criteria_results)
    return passed / n, {"passed": passed, "total": n}
