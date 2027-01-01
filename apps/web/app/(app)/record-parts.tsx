'use client';

import dynamic from 'next/dynamic';
import { later, part } from './later';
import { LoadingLines } from './loading-parts';

// The parts under a record's own details. Their scripts and their data come after the top of the page.
export const FilesPanel = later(dynamic(() => part(() => import('./files-panel').then((m) => m.FilesPanel)), { loading: () => <LoadingLines /> }));
export const RecordAi = later(dynamic(() => part(() => import('./record-ai').then((m) => m.RecordAi)), { loading: () => <LoadingLines /> }));
export const RecordMail = later(dynamic(() => part(() => import('./record-mail').then((m) => m.RecordMail)), { loading: () => <LoadingLines /> }));
export const RecordSms = later(dynamic(() => part(() => import('./record-sms').then((m) => m.RecordSms)), { loading: () => <LoadingLines /> }));
export const TaskPanel = later(dynamic(() => part(() => import('./task-list').then((m) => m.TaskPanel)), { loading: () => <LoadingLines /> }));
export const Timeline = later(dynamic(() => part(() => import('./timeline').then((m) => m.Timeline)), { loading: () => <LoadingLines /> }));
