import * as React from 'react';
import { cn } from '../utils';
import { Label } from './label';

/**
 * A label, control and optional hint or error, stacked. The control (the one
 * child element) gets aria-describedby for the hint or error and
 * aria-invalid while there is an error, so screen readers announce both.
 * content-start keeps label, control and note packed at the top: a field
 * beside a taller one in a grid row never spreads apart, so labels and
 * inputs line up across the row.
 */
export function Field({ label, htmlFor, hint, error, className, children }: {
  label: string; htmlFor: string; hint?: string; error?: string | null; className?: string; children: React.ReactElement;
}) {
  const noteId = error ? `${htmlFor}-error` : hint ? `${htmlFor}-hint` : undefined;
  const control = children as React.ReactElement<{ 'aria-describedby'?: string; 'aria-invalid'?: boolean }>;
  const describedBy = [control.props['aria-describedby'], noteId].filter(Boolean).join(' ') || undefined;
  return (
    <div data-slot="field" className={cn('grid content-start gap-2', className)}>
      <Label htmlFor={htmlFor}>{label}</Label>
      {React.cloneElement(control, { 'aria-describedby': describedBy, 'aria-invalid': error ? true : undefined })}
      {error ? <p id={noteId} className="text-sm text-destructive">{error}</p> : hint ? <p id={noteId} className="text-xs text-muted-foreground">{hint}</p> : null}
    </div>
  );
}
