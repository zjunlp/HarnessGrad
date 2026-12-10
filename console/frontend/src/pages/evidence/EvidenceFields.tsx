import { useId, type ReactNode } from "react";
import { FieldLabel } from "../../components/primitives/Feedback";
import Select from "../../components/primitives/Select";
import type { EvidenceCopy } from "./copy";
import type { ConcernDraft, EvidenceRun, Selection } from "./model";

export function Field({ label, children, wide = false, htmlFor, required }: {
  label: string; children: ReactNode; wide?: boolean; htmlFor?: string; required?: boolean;
}) {
  const className = `grid min-w-0 gap-1.5${wide ? " sm:col-span-2" : ""}`;
  if (htmlFor) return (
    <div className={className}>
      <label htmlFor={htmlFor}><FieldLabel required={required}>{label}</FieldLabel></label>
      {children}
    </div>
  );
  return (
    <label className={className}>
      <FieldLabel required={required}>{label}</FieldLabel>
      {children}
    </label>
  );
}

function labelOf(labels: ReadonlyMap<string, string>, value: string): string {
  return labels.get(value) ?? value;
}

export function RoundPicker({
  runs, value, onChange, t, format, runLabel, roundLabel, runId, roundId, runClass, roundClass, optional = false,
}: {
  runs: EvidenceRun[];
  value: Selection;
  onChange: (selection: Selection) => void;
  t: EvidenceCopy;
  format: Intl.NumberFormat;
  runLabel: string;
  roundLabel: string;
  runId?: string;
  roundId?: string;
  runClass?: string;
  roundClass?: string;
  optional?: boolean;
}) {
  const pickerId = useId();
  const runFieldId = runId ?? `${pickerId}-run`;
  const roundFieldId = roundId ?? `${pickerId}-round`;
  const run = runs.find((candidate) => candidate.id === value.run);
  const scoreKinds = new Map([
    ["training", t.training], ["exam", t.exam], ["accuracy", t.accuracy], ["score", t.score],
    ["reward", t.reward], ["pass_rate", t.pass_rate],
  ]);

  return (
    <>
      <Field label={runLabel} htmlFor={runFieldId} required={!optional}>
        <Select
          id={runFieldId}
          className={`input w-full ${runClass ?? ""}`}
          aria-required={!optional}
          value={value.run}
          onValueChange={(run) => onChange({ run, round: "" })}
          options={[
            { value: "", label: optional ? t.none : t.choose },
            ...runs.map((item) => ({ value: item.id, label: item.id })),
          ]}
        />
      </Field>
      <Field label={roundLabel} htmlFor={roundFieldId} required={!optional || Boolean(run)}>
        <Select
          id={roundFieldId}
          className={`input w-full ${roundClass ?? ""}`}
          aria-required={!optional || Boolean(run)}
          value={value.round}
          disabled={!run}
          onValueChange={(round) => onChange({ run: value.run, round })}
          options={[
            { value: "", label: t.choose },
            ...(run?.rounds ?? []).map((point) => {
              const score = point.score === null ? "—" : format.format(point.score);
              const kind = labelOf(scoreKinds, point.scoreKind || "score");
              return { value: point.round, label: String(point.round), detail: `${kind} ${score}` };
            }),
          ]}
        />
      </Field>
    </>
  );
}

export function ConcernFields({
  concern, runs, t, format, update, remove,
}: {
  concern: ConcernDraft;
  runs: EvidenceRun[];
  t: EvidenceCopy;
  format: Intl.NumberFormat;
  update: (patch: Partial<ConcernDraft>) => void;
  remove: () => void;
}) {
  const statusId = useId();
  return (
    <div className="concern grid gap-3 rounded-lg bg-inset p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <strong>{t.concern}</strong>
        <button className="btn btn--sm btn--ghost" type="button" onClick={remove}>{t.remove}</button>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label={t.id} required>
          <input className="input id w-full" value={concern.id} required
            onChange={(event) => update({ id: event.currentTarget.value })} />
        </Field>
        <Field label={t.status} htmlFor={statusId}>
          <Select id={statusId} className="input status w-full" value={concern.status}
            onValueChange={(status) => update({ status: status === "unmeasured" ? "unmeasured" : "measured" })}
            options={[
              { value: "measured", label: t.measured },
              { value: "unmeasured", label: t.unmeasured },
            ]} />
        </Field>
        <Field label={t.concern} required wide>
          <textarea className="input concern-text min-h-20 w-full" value={concern.concern} required
            onChange={(event) => update({ concern: event.currentTarget.value })} />
        </Field>
        {concern.status === "unmeasured" ? (
          <Field label={t.reason} required wide>
            <textarea className="input reason min-h-20 w-full" value={concern.reason} required
              onChange={(event) => update({ reason: event.currentTarget.value })} />
          </Field>
        ) : (
          <>
            <RoundPicker runs={runs} value={concern.result} onChange={(result) => update({ result })}
              {...{ t, format }} runLabel={t.resultRun} roundLabel={t.resultRound}
              runClass="result-run" roundClass="result-round" />
            <RoundPicker runs={runs} value={concern.baseline} onChange={(baseline) => update({ baseline })}
              {...{ t, format }} runLabel={t.baselineRun} roundLabel={t.baselineRound}
              runClass="baseline-run" roundClass="baseline-round" optional />
          </>
        )}
      </div>
    </div>
  );
}
