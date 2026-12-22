import { Body, Controller, Get, Header, HttpCode, Param, Patch, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  bookingTimesQuery, createBookingPageInput, listBookingsQuery, makeBookingInput, moveBookingInput, openBookingInput, setBookingStatusInput, updateBookingPageInput,
  type Booking, type BookingList, type BookingPage, type BookingReceipt, type BookingTimes, type BookingTimesQuery, type CreateBookingPageInput, type ListBookingsQuery,
  type MakeBookingInput, type MoveBookingInput, type OpenBookingInput, type PublicBookingPage, type SetBookingStatusInput, type UpdateBookingPageInput,
} from '@c2b/schemas';
import { IdPipe, ZodPipe } from '../zod.pipe.js';
import type { AuthContext } from '../auth/auth.service.js';
import { Auth, SessionGuard } from '../auth/session.guard.js';
import { requestMeta } from '../auth/session-cookie.js';
import { BookingsService } from './bookings.service.js';

const uuid = new IdPipe();

@Controller('v1')
@UseGuards(SessionGuard)
export class BookingsController {
  constructor(private readonly bookings: BookingsService) {}

  @Get('booking-pages')
  pages(@Auth() auth: AuthContext): Promise<BookingPage[]> {
    return this.bookings.pages(auth);
  }

  @Get('booking-pages/:id')
  page(@Auth() auth: AuthContext, @Param('id', uuid) id: string): Promise<BookingPage> {
    return this.bookings.page(auth, id);
  }

  @Post('booking-pages')
  async createPage(@Auth() auth: AuthContext, @Body(new ZodPipe(createBookingPageInput)) body: CreateBookingPageInput, @Req() req: FastifyRequest,
    @Res({ passthrough: true }) res: FastifyReply): Promise<BookingPage> {
    const { page, created } = await this.bookings.createPage(auth, body, requestMeta(req));
    res.status(created ? 201 : 200);
    return page;
  }

  @Patch('booking-pages/:id')
  updatePage(@Auth() auth: AuthContext, @Param('id', uuid) id: string, @Body(new ZodPipe(updateBookingPageInput)) body: UpdateBookingPageInput, @Req() req: FastifyRequest): Promise<BookingPage> {
    return this.bookings.updatePage(auth, id, body, requestMeta(req));
  }

  @Get('bookings')
  list(@Auth() auth: AuthContext, @Query(new ZodPipe(listBookingsQuery)) query: ListBookingsQuery): Promise<BookingList> {
    return this.bookings.list(auth, query);
  }

  @Patch('bookings/:id')
  setStatus(@Auth() auth: AuthContext, @Param('id', uuid) id: string, @Body(new ZodPipe(setBookingStatusInput)) body: SetBookingStatusInput, @Req() req: FastifyRequest): Promise<Booking> {
    return this.bookings.setStatus(auth, id, body, requestMeta(req));
  }
}

/** Used by visitors, without signing in. */
@Controller('v1/public-bookings')
export class PublicBookingsController {
  constructor(private readonly bookings: BookingsService) {}

  @Get('pages/:id')
  @Header('cache-control', 'no-store')
  open(@Param('id', uuid) id: string, @Req() req: FastifyRequest): Promise<PublicBookingPage> {
    return this.bookings.open(id, req.ip);
  }

  @Get('pages/:id/times')
  @Header('cache-control', 'no-store')
  times(@Param('id', uuid) id: string, @Query(new ZodPipe(bookingTimesQuery)) query: BookingTimesQuery, @Req() req: FastifyRequest): Promise<BookingTimes> {
    return this.bookings.times(id, query, req.ip);
  }

  @Post('pages/:id')
  @HttpCode(200)
  make(@Param('id', uuid) id: string, @Body(new ZodPipe(makeBookingInput)) body: MakeBookingInput, @Req() req: FastifyRequest): Promise<BookingReceipt> {
    return this.bookings.make(id, body, requestMeta(req));
  }

  /** The token goes in the body, so it is never in an address or a log. */
  @Post('open')
  @HttpCode(200)
  see(@Body(new ZodPipe(openBookingInput)) body: OpenBookingInput, @Req() req: FastifyRequest): Promise<BookingReceipt> {
    return this.bookings.see(body.id, body.token, req.ip);
  }

  @Post('move')
  @HttpCode(200)
  move(@Body(new ZodPipe(moveBookingInput)) body: MoveBookingInput, @Req() req: FastifyRequest): Promise<BookingReceipt> {
    return this.bookings.change(body.id, body.token, body.startsAt, requestMeta(req));
  }

  @Post('cancel')
  @HttpCode(200)
  cancel(@Body(new ZodPipe(openBookingInput)) body: OpenBookingInput, @Req() req: FastifyRequest): Promise<BookingReceipt> {
    return this.bookings.change(body.id, body.token, null, requestMeta(req));
  }
}
