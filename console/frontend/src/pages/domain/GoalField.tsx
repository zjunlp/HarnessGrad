import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ComponentType, RefObject } from 'react';

export type GoalFieldProps = {
  inputRef: RefObject<HTMLElement | null>;
  label: string;
  placeholder: string;
  value: string;
  invalid: boolean;
  describedBy?: string;
  onChange: (text: string) => void;
  onSubmit: () => void;
};

export type GoalEditorProps = GoalFieldProps & {
  handoff: { anchor: number; head: number; focused: boolean };
};

export default function GoalField(props: GoalFieldProps) {
  const fallback = useRef<HTMLTextAreaElement | null>(null);
  const [Editor, setEditor] = useState<ComponentType<GoalEditorProps> | null>(null);
  const [composing, setComposing] = useState(false);
  const [handoff, setHandoff] = useState<GoalEditorProps['handoff'] | null>(null);

  useEffect(() => {
    let mounted = true;
    // Keep the textarea usable while the editor loads, including on a failed chunk request.
    void import('./GoalMarkdownEditor').then(module => {
      if (mounted) setEditor(() => module.default);
    }).catch(() => {});
    return () => { mounted = false; };
  }, []);

  useLayoutEffect(() => {
    const input = fallback.current;
    if (!input || !Editor || composing) return;
    const { selectionStart, selectionEnd, selectionDirection } = input;
    const backward = selectionDirection === 'backward';
    setHandoff({
      anchor: backward ? selectionEnd : selectionStart,
      head: backward ? selectionStart : selectionEnd,
      focused: document.activeElement === input,
    });
  }, [Editor, composing]);

  return (
    <div className="min-w-0 text-[15px] text-ink" onKeyDownCapture={event => {
      if (event.key !== 'Enter' || (!event.metaKey && !event.ctrlKey) || event.altKey || event.shiftKey
          || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || composing) return;
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) props.onSubmit();
    }}>
      {Editor && handoff ? <Editor {...props} handoff={handoff} /> : (
        <textarea className="block min-h-26 w-full resize-y rounded-lg bg-transparent px-2.5 py-1.5 outline-none"
          ref={node => { fallback.current = props.inputRef.current = node; }}
          id="domain-goal" rows={4} aria-label={props.label} aria-required="true"
          aria-invalid={props.invalid || undefined}
          aria-describedby={props.invalid ? 'domain-goal-error' : props.describedBy}
          placeholder={props.placeholder} value={props.value}
          onCompositionStart={() => setComposing(true)} onCompositionEnd={() => setComposing(false)}
          onChange={event => props.onChange(event.currentTarget.value)} />
      )}
    </div>
  );
}
