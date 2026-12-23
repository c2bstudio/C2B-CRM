'use client';

import type { ComponentProps } from 'react';
import { RecordPicker } from '../record-picker';

type Props = Omit<ComponentProps<typeof RecordPicker>, 'kind'>;

/** Picks any contact by searching the server. */
export const ContactPicker = (props: Props) => <RecordPicker kind="contacts" {...props} />;
/** Picks any company by searching the server. */
export const CompanyPicker = (props: Props) => <RecordPicker kind="companies" {...props} />;
/** Picks any project by searching the server. */
export const ProjectPicker = (props: Props) => <RecordPicker kind="projects" {...props} />;
