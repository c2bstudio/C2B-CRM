import { Body, Controller, Delete, Get, Header, HttpCode, Param, Patch, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  createFileInput, filesQuery, updateFileInput,
  type CreatedFile, type CreateFileInput, type FileLink, type FilesQuery, type StoredFile, type UpdateFileInput,
} from '@c2b/schemas';
import { IdPipe, ZodPipe } from '../zod.pipe.js';
import type { AuthContext } from '../auth/auth.service.js';
import { limitFileUploads } from '../auth/rate-limit.js';
import { Auth, SessionGuard } from '../auth/session.guard.js';
import { requestMeta } from '../auth/session-cookie.js';
import { FilesService } from './files.service.js';

const uuid = new IdPipe();

@Controller('v1/files')
@UseGuards(SessionGuard)
export class FilesController {
  constructor(private readonly files: FilesService) {}

  @Get()
  list(@Auth() auth: AuthContext, @Query(new ZodPipe(filesQuery)) query: FilesQuery): Promise<StoredFile[]> {
    return this.files.list(auth, query);
  }

  @Post()
  @Header('cache-control', 'no-store')
  async create(@Auth() auth: AuthContext, @Body(new ZodPipe(createFileInput)) body: CreateFileInput,
    @Req() req: FastifyRequest, @Res({ passthrough: true }) res: FastifyReply): Promise<CreatedFile> {
    await limitFileUploads(auth.userId);
    const { made, created } = await this.files.create(auth, body, requestMeta(req));
    res.status(created ? 201 : 200);
    return made;
  }

  @Post(':id/uploaded')
  @HttpCode(200)
  uploaded(@Auth() auth: AuthContext, @Param('id', uuid) id: string): Promise<StoredFile> {
    return this.files.uploaded(auth, id);
  }

  @Get(':id/link')
  @Header('cache-control', 'no-store')
  link(@Auth() auth: AuthContext, @Param('id', uuid) id: string): Promise<FileLink> {
    return this.files.link(auth, id);
  }

  @Patch(':id')
  update(@Auth() auth: AuthContext, @Param('id', uuid) id: string, @Body(new ZodPipe(updateFileInput)) body: UpdateFileInput, @Req() req: FastifyRequest): Promise<StoredFile> {
    return this.files.update(auth, id, body, requestMeta(req));
  }

  @Delete(':id')
  @HttpCode(204)
  remove(@Auth() auth: AuthContext, @Param('id', uuid) id: string, @Req() req: FastifyRequest): Promise<void> {
    return this.files.remove(auth, id, requestMeta(req));
  }
}
