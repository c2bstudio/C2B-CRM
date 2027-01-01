import * as React from 'react';
import { cn } from '../utils';

export function Card({ className, ...props }: React.ComponentProps<'div'>) {
  return <div data-slot="card" className={cn('flex flex-col gap-4 rounded-lg border bg-card py-4 text-card-foreground has-[>[data-slot=card-header]:first-child]:pt-0 has-[>[data-slot=card-header]:only-child]:pb-0 has-[>form>[data-slot=card-header]:first-child]:pt-0 [&>form:has(>[data-slot=card-header])]:flex [&>form:has(>[data-slot=card-header])]:flex-col [&>form:has(>[data-slot=card-header])]:gap-4', className)} {...props} />;
}
export function CardHeader({ className, ...props }: React.ComponentProps<'div'>) {
  return <div data-slot="card-header" className={cn('grid gap-1 rounded-t-lg border-b bg-band px-4 py-3', className)} {...props} />;
}
export function CardTitle({ className, ...props }: React.ComponentProps<'h2'>) {
  return <h2 data-slot="card-title" className={cn('text-sm font-bold leading-5', className)} {...props} />;
}
export function CardDescription({ className, ...props }: React.ComponentProps<'p'>) {
  return <p data-slot="card-description" className={cn('text-sm text-muted-foreground', className)} {...props} />;
}
export function CardContent({ className, ...props }: React.ComponentProps<'div'>) {
  return <div data-slot="card-content" className={cn('px-4', className)} {...props} />;
}
export function CardFooter({ className, ...props }: React.ComponentProps<'div'>) {
  return <div data-slot="card-footer" className={cn('flex items-center px-4', className)} {...props} />;
}
