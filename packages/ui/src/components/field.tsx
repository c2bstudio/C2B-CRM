import * as React from 'react';
import { cn } from '../utils';
import { Label } from './label';

/** A label, control and optional hint or error, stacked. */
export function Field({ label, htmlFor, hint, error, className, children }: {
  label: string; htmlFor: string; hint?: string; error?: string | null; className?: string; children: React.ReactNode;
}) {
  return (
    <div data-slot="field" className={cn('grid gap-2', className)}>
      <Label htmlFor={htmlFor}>{label}</Label>
      {children}
      {error ? <p className="text-sm text-destructive">{error}</p> : hint ? <p className="text-xs text-muted-foreground">{hint}</p> : null}
    </div>
  );
}
