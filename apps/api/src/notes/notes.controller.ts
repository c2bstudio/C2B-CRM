import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  createNoteInput, timelineQuery, updateNoteInput,
  type CreateNoteInput, type Note, type TimelinePage, type TimelineQuery, type UpdateNoteInput,
} from '@c2b/schemas';
import { IdPipe, ZodPipe } from '../zod.pipe.js';
import type { AuthContext } from '../auth/auth.service.js';
import { Auth, SessionGuard } from '../auth/session.guard.js';
import { requestMeta } from '../auth/session-cookie.js';
import { NotesService } from './notes.service.js';

const uuid = new IdPipe();

/** A record's timeline, and the notes and calls on it. */
@Controller('v1')
@UseGuards(SessionGuard)
export class NotesController {
  constructor(private readonly notes: NotesService) {}

  @Get('timeline')
  timeline(@Auth() auth: AuthContext, @Query(new ZodPipe(timelineQuery)) query: TimelineQuery): Promise<TimelinePage> {
    return this.notes.timeline(auth, query);
  }

  /** 201 when added; 200 when a retry with the same id finds the note already there. */
  @Post('notes')
  async create(@Auth() auth: AuthContext, @Body(new ZodPipe(createNoteInput)) body: CreateNoteInput,
    @Req() req: FastifyRequest, @Res({ passthrough: true }) res: FastifyReply): Promise<Note> {
    const { note, created } = await this.notes.create(auth, body, requestMeta(req));
    res.status(created ? 201 : 200);
    return note;
  }

  @Patch('notes/:id')
  update(@Auth() auth: AuthContext, @Param('id', uuid) id: string,
    @Body(new ZodPipe(updateNoteInput)) body: UpdateNoteInput, @Req() req: FastifyRequest): Promise<Note> {
    return this.notes.update(auth, id, body, requestMeta(req));
  }

  @Delete('notes/:id')
  @HttpCode(204)
  remove(@Auth() auth: AuthContext, @Param('id', uuid) id: string, @Req() req: FastifyRequest): Promise<void> {
    return this.notes.remove(auth, id, requestMeta(req));
  }
}
