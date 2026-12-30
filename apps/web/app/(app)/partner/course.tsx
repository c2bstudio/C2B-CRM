'use client';

import { useState, type FormEvent } from 'react';
import type { PartnerCourse, PartnerCourseResult } from '@c2b/schemas';
import { Button } from '@c2b/ui/button';
import { api } from '@/lib/api';
import { errorMessage, useUnloadWarning } from '@/lib/save';

/** Lessons, then the questions. The server knows the answers. */
export function Course({ passed, onPassed }: { passed: boolean; onPassed: () => void }) {
  const [course, setCourse] = useState<PartnerCourse | null>(null);
  const [answers, setAnswers] = useState<Record<number, number>>({});
  const [result, setResult] = useState<PartnerCourseResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useUnloadWarning(Object.keys(answers).length > 0 && !result?.passed);

  async function open() {
    setBusy(true);
    setError(null);
    try { setCourse(await api<PartnerCourse>('/v1/partner/course')); } catch (err) { setError(errorMessage(err)); } finally { setBusy(false); }
  }
  async function check(e: FormEvent) {
    e.preventDefault();
    if (course!.questions.some((_, i) => answers[i] === undefined)) return setError('Answer every question first');
    setBusy(true);
    setError(null);
    try {
      const said = await api<PartnerCourseResult>('/v1/partner/course', { method: 'POST', body: { answers: course!.questions.map((_, i) => answers[i]) } });
      setResult(said);
      if (said.passed) onPassed();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  const failed = error && <p role="alert" className="text-sm text-destructive">{error}</p>;
  if (!course) return <>{failed}<Button variant={passed ? 'ghost' : 'default'} className="w-fit" disabled={busy} onClick={() => void open()}>{busy ? 'Opening…' : passed ? 'Read the course again' : 'Start the course'}</Button></>;
  return (
    <div className="grid gap-6">
      {course.lessons.map((l, i) => (
        <section key={l.title} className="grid gap-2">
          <h3 className="font-medium">{i + 1}. {l.title}</h3>
          {l.text.map((t) => <p key={t} className="max-w-prose text-sm">{t}</p>)}
        </section>
      ))}
      <form method="post" noValidate onSubmit={(e) => void check(e)} className="grid gap-5 border-t pt-5">
        <p className="text-sm text-muted-foreground">{course.pass} of {course.questions.length} right answers pass. Try as often as you like.</p>
        {course.questions.map((q, i) => (
          <fieldset key={q.text} disabled={busy} className="grid min-w-0 gap-2">
            <legend className="mb-1 text-sm font-medium">{q.text}</legend>
            {q.choices.map((c, n) => (
              <label key={c} className="flex items-start gap-2 text-sm">
                <input type="radio" name={`q${i}`} className="mt-0.5 size-4 shrink-0 accent-brand" checked={answers[i] === n} onChange={() => { setResult(null); setAnswers((a) => ({ ...a, [i]: n })); }} />{c}
              </label>
            ))}
            {result?.wrong.includes(i) && <p className="text-sm text-destructive">Not right. Look at the lessons again.</p>}
          </fieldset>
        ))}
        <p role="status" className="text-sm">{result && (result.passed ? 'You passed. Your certificate is ready.' : `${course.questions.length - result.wrong.length} of ${course.questions.length} are right.`)}</p>
        {failed}
        <Button type="submit" className="w-fit" disabled={busy}>{busy ? 'Checking…' : 'Check my answers'}</Button>
      </form>
    </div>
  );
}
