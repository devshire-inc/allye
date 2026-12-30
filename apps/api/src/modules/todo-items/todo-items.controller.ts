import {
  Controller,
  Get,
  Post,
  Body,
  Patch,
  Param,
  Delete,
  Query,
  Request,
  UseGuards,
  ParseUUIDPipe,
  ParseEnumPipe,
  HttpCode,
  Optional,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse, ApiBearerAuth, ApiQuery, ApiParam, ApiBody } from '@nestjs/swagger';
import { AuthGuard } from '../../access/permissions/guards/auth.guard';
import { TodoItemsService } from './todo-items.service';
import { CreateTodoItemDto } from './dto/create-todo-item.dto';
import { UpdateTodoItemDto } from './dto/update-todo-item.dto';
import { UpdateTodoStatusDto } from './dto/update-todo-status.dto.js';
import { UpdateTodoPriorityDto } from './dto/update-todo-priority.dto.js';
import { TodoSearchQueryDto, TodoUpcomingQueryDto } from './dto/todo-query.dto.js';
import { TodoFilterDto } from './dto/todo-filter.dto';
import { MoveTodoDto } from './dto/move-todo.dto.js';
import { TodoPositionService } from './todo-position.service.js';
import { TodoChecklistService } from './todo-checklist.service.js';
import { CreateChecklistItemDto, UpdateChecklistItemDto } from './dto/checklist-item.dto.js';
import { TodoViewCountsQueryDto, TodoViewQueryWithSpecDto } from './dto/todo-view.dto.js';
import { buildTodoSpecContext } from './todo-spec-link.resolver.js';
import { TODO_BUCKETS, TodoBucket } from './todo-view-query.js';
import { TodoUserThrottlerGuard, TodoWriteThrottle } from './user-throttler.guard.js';
import { validationFailed } from '../../common/http/api-error.js';

/** `:id` must be a UUID (BR-06): a malformed id is a VALIDATION_FAILED 400 naming the param, never a 404/500. */
const todoIdPipe = new ParseUUIDPipe({
  exceptionFactory: () =>
    validationFailed([{ field: 'id', constraints: ['isUuid'], messages: ['id must be a UUID'] }]),
});

/** `:itemId` must be a UUID: a malformed id is a VALIDATION_FAILED 400 naming the param. */
const itemIdPipe = new ParseUUIDPipe({
  exceptionFactory: () =>
    validationFailed([{ field: 'itemId', constraints: ['isUuid'], messages: ['itemId must be a UUID'] }]),
});

/** `:bucket` must be one of the four views: anything else is a VALIDATION_FAILED 400. */
const bucketPipe = new ParseEnumPipe(TODO_BUCKETS, {
  exceptionFactory: () =>
    validationFailed([
      { field: 'bucket', constraints: ['isIn'], messages: [`bucket must be one of ${TODO_BUCKETS.join(', ')}`] },
    ]),
});

@ApiTags('todo-items')
@Controller('todo-items')
@UseGuards(AuthGuard, TodoUserThrottlerGuard)
@ApiBearerAuth()
export class TodoItemsController {
  constructor(
    private readonly service: TodoItemsService,
    @Optional() private readonly positions?: TodoPositionService,
    @Optional() private readonly checklist?: TodoChecklistService,
  ) {}

  @Post()
  @ApiOperation({ summary: 'Create a new todo item' })
  @ApiResponse({ status: 201, description: 'Todo item created successfully' })
  @ApiResponse({ status: 400, description: 'Bad request' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 404, description: 'SPEC_NOT_FOUND_OR_UNREADABLE: specKey names no spec you can read' })
  create(@Request() req: any, @Body() createTodoItemDto: CreateTodoItemDto) {
    return this.service.create(req.user.userId, createTodoItemDto, buildTodoSpecContext(req));
  }

  @Get()
  @ApiOperation({
    summary: 'Get all todo items for the current user',
    description:
      'Optional order=position (manual order) and spec=KEY-NN (your open todos of that readable spec; unknown and unreadable specs answer the same 404). Every row carries checklist_total, checklist_done and spec.',
  })
  @ApiResponse({ status: 404, description: 'SPEC_NOT_FOUND_OR_UNREADABLE: spec names no spec you can read' })
  @ApiResponse({ status: 200, description: 'Todo items retrieved successfully' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  findAll(@Request() req: any, @Query() filters: TodoFilterDto) {
    return this.service.findAll(req.user.userId, filters, buildTodoSpecContext(req));
  }

  @Get('stats')
  @ApiOperation({ summary: 'Get todo items statistics for the current user' })
  @ApiResponse({ status: 200, description: 'Statistics retrieved successfully' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  getStats(@Request() req: any) {
    return this.service.getStats(req.user.userId);
  }

  @Get('categories')
  @ApiOperation({ summary: 'Get all categories used by the current user' })
  @ApiResponse({ status: 200, description: 'Categories retrieved successfully' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  getCategories(@Request() req: any) {
    return this.service.getCategories(req.user.userId);
  }

  @Get('tags')
  @ApiOperation({ summary: 'Get all tags used by the current user' })
  @ApiResponse({ status: 200, description: 'Tags retrieved successfully' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  getTags(@Request() req: any) {
    return this.service.getTags(req.user.userId);
  }

  @Get('search')
  @ApiOperation({ summary: 'Search todo items by text' })
  @ApiQuery({ name: 'q', description: 'Search query (2-100 characters)' })
  @ApiResponse({ status: 200, description: 'Search results retrieved successfully' })
  @ApiResponse({ status: 400, description: 'Search query too short' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  search(@Request() req: any, @Query() query: TodoSearchQueryDto) {
    return this.service.search(req.user.userId, query.q, buildTodoSpecContext(req));
  }

  @Get('overdue')
  @ApiOperation({
    summary: 'Get overdue todo items',
    description:
      'Legacy filter: open todos whose due_date is before now. On the same day it can differ from the overdue group of GET views (Today), which compares the planning day with the client local date.',
  })
  @ApiResponse({ status: 200, description: 'Overdue items retrieved successfully' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  getOverdue(@Request() req: any) {
    return this.service.getOverdue(req.user.userId, buildTodoSpecContext(req));
  }

  @Get('upcoming')
  @ApiOperation({ summary: 'Get upcoming todo items' })
  @ApiQuery({ name: 'days', description: 'Number of days ahead (default: 7, 1-365)', required: false, type: Number })
  @ApiResponse({ status: 200, description: 'Upcoming items retrieved successfully' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  getUpcoming(@Request() req: any, @Query() query: TodoUpcomingQueryDto) {
    return this.service.getUpcoming(req.user.userId, query.days ?? 7, buildTodoSpecContext(req));
  }

  @Get('views')
  @ApiOperation({ summary: 'Counts of the Today, Upcoming, Someday and Logbook views (owner only)' })
  @ApiQuery({ name: 'today', description: 'Client local date, YYYY-MM-DD, within 2 days of the UTC date' })
  @ApiQuery({
    name: 'utc_offset',
    required: false,
    type: Number,
    description: 'Minutes east of UTC (UTC-3 is -180), -840..840; without it closed_today is null',
  })
  @ApiResponse({ status: 200, description: '{ today: { total, overdue, now, later, closed_today }, upcoming, someday, logbook, version }' })
  @ApiResponse({ status: 400, description: 'Invalid today or utc_offset (VALIDATION_FAILED)' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  getViewCounts(@Request() req: any, @Query() query: TodoViewCountsQueryDto) {
    return this.service.getViewCounts(req.user.userId, query);
  }

  @Get('views/:bucket')
  @ApiOperation({ summary: 'One page of a view (today, upcoming, someday, logbook) of the current user' })
  @ApiParam({ name: 'bucket', enum: TODO_BUCKETS })
  @ApiQuery({ name: 'today', description: 'Client local date, YYYY-MM-DD, within 2 days of the UTC date' })
  @ApiQuery({ name: 'limit', required: false, type: Number, description: 'Default 50; 1-200 (Logbook 1-100)' })
  @ApiQuery({ name: 'cursor', required: false, description: 'next_cursor of the previous page, same view and sort' })
  @ApiQuery({ name: 'sort', required: false, description: 'manual (default), priority, date, created, title; closed_at for the Logbook only' })
  @ApiQuery({ name: 'q', required: false, description: 'Text in title or content, 2-100 characters; % and _ are literal' })
  @ApiQuery({ name: 'priority', required: false, description: 'low, medium, high or urgent' })
  @ApiQuery({ name: 'tag', required: false, description: 'One tag, case-insensitive' })
  @ApiQuery({ name: 'category', required: false, description: 'Category' })
  @ApiQuery({ name: 'spec', required: false, description: 'Spec key KEY-NN: only your todos linked to that spec; unknown and unreadable specs answer the same 404' })
  @ApiResponse({ status: 200, description: '{ items, next_cursor }' })
  @ApiResponse({ status: 400, description: 'VALIDATION_FAILED (today, limit, sort, q, filters, spec) or INVALID_CURSOR' })
  @ApiResponse({ status: 404, description: 'SPEC_NOT_FOUND_OR_UNREADABLE: No spec with key X that you can read.' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  getView(
    @Request() req: any,
    @Param('bucket', bucketPipe) bucket: TodoBucket,
    @Query() query: TodoViewQueryWithSpecDto,
  ) {
    return this.service.getView(req.user.userId, bucket, query, buildTodoSpecContext(req));
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get a todo item by ID' })
  @ApiResponse({ status: 200, description: 'Todo item retrieved successfully' })
  @ApiResponse({ status: 404, description: 'Todo item not found' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  findOne(@Request() req: any, @Param('id', todoIdPipe) id: string) {
    return this.service.findOne(req.user.userId, id, buildTodoSpecContext(req));
  }

  @Patch(':id')
  @ApiOperation({ summary: 'Update a todo item' })
  @ApiResponse({ status: 200, description: 'Todo item updated successfully' })
  @ApiResponse({ status: 404, description: 'Todo item not found, or SPEC_NOT_FOUND_OR_UNREADABLE for specKey' })
  @ApiResponse({ status: 400, description: 'Bad request' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  update(
    @Request() req: any,
    @Param('id', todoIdPipe) id: string,
    @Body() updateTodoItemDto: UpdateTodoItemDto,
  ) {
    return this.service.update(req.user.userId, id, updateTodoItemDto, buildTodoSpecContext(req));
  }

  @Post(':id/move')
  @TodoWriteThrottle('move')
  @HttpCode(200)
  @ApiResponse({ status: 429, description: 'Over 120 moves per minute per user; Retry-After in seconds' })
  @ApiOperation({ summary: 'Move an open todo between its neighbours in the owner\'s manual order (owner only)' })
  @ApiParam({ name: 'id', description: 'The todo to move (UUID)' })
  @ApiBody({ type: MoveTodoDto })
  @ApiResponse({ status: 200, description: '{ todo, renumbered }: the full todo resource; renumbered=true means clients should refetch their views' })
  @ApiResponse({ status: 400, description: 'VALIDATION_FAILED: neither neighbour, the same id twice, the todo as its own neighbour, unknown body fields' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 404, description: 'TODO_NOT_FOUND: unknown or foreign todo or neighbour (one identical body)' })
  @ApiResponse({ status: 409, description: 'TODO_CLOSED: Reopen the todo before moving it.' })
  move(@Request() req: any, @Param('id', todoIdPipe) id: string, @Body() dto: MoveTodoDto) {
    if (!this.positions) throw new Error('TodoPositionService is not provided');
    return this.positions.move(req.user.userId, id, dto, buildTodoSpecContext(req));
  }

  private checklistService(): TodoChecklistService {
    if (!this.checklist) throw new Error('TodoChecklistService is not provided');
    return this.checklist;
  }

  @Post(':id/checklist')
  @TodoWriteThrottle('checklist')
  @ApiResponse({ status: 429, description: 'Over 240 checklist writes per minute per user; Retry-After in seconds' })
  @ApiOperation({ summary: 'Add a checklist item at the end of a todo (owner only; allowed on closed todos)' })
  @ApiParam({ name: 'id', description: 'The todo (UUID)' })
  @ApiBody({ type: CreateChecklistItemDto })
  @ApiResponse({ status: 201, description: 'The item: { id, text, done, done_at, position }' })
  @ApiResponse({ status: 400, description: 'VALIDATION_FAILED: text empty, over 200 characters, not a string, unknown fields' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 404, description: 'TODO_NOT_FOUND: unknown or foreign todo (one identical body)' })
  @ApiResponse({ status: 409, description: 'CHECKLIST_LIMIT_REACHED: 50 items per todo, 20000 per user' })
  addChecklistItem(@Request() req: any, @Param('id', todoIdPipe) id: string, @Body() dto: CreateChecklistItemDto) {
    return this.checklistService().create(req.user.userId, id, dto);
  }

  @Patch(':id/checklist/:itemId')
  @TodoWriteThrottle('checklist')
  @ApiResponse({ status: 429, description: 'Over 240 checklist writes per minute per user; Retry-After in seconds' })
  @ApiOperation({ summary: 'Edit and/or toggle a checklist item (owner only)' })
  @ApiParam({ name: 'id', description: 'The todo (UUID)' })
  @ApiParam({ name: 'itemId', description: 'The checklist item of that todo (UUID)' })
  @ApiBody({ type: UpdateChecklistItemDto })
  @ApiResponse({ status: 200, description: 'The item; done=true sets done_at, done=false clears it' })
  @ApiResponse({ status: 400, description: 'VALIDATION_FAILED: neither text nor done, invalid values, unknown fields' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 404, description: 'TODO_NOT_FOUND or CHECKLIST_ITEM_NOT_FOUND (unknown, foreign or another todo\'s item)' })
  updateChecklistItem(
    @Request() req: any,
    @Param('id', todoIdPipe) id: string,
    @Param('itemId', itemIdPipe) itemId: string,
    @Body() dto: UpdateChecklistItemDto,
  ) {
    return this.checklistService().update(req.user.userId, id, itemId, dto);
  }

  @Delete(':id/checklist/:itemId')
  @TodoWriteThrottle('checklist')
  @ApiResponse({ status: 429, description: 'Over 240 checklist writes per minute per user; Retry-After in seconds' })
  @HttpCode(204)
  @ApiOperation({ summary: 'Remove a checklist item (owner only)' })
  @ApiParam({ name: 'id', description: 'The todo (UUID)' })
  @ApiParam({ name: 'itemId', description: 'The checklist item of that todo (UUID)' })
  @ApiResponse({ status: 204, description: 'Removed' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 404, description: 'TODO_NOT_FOUND or CHECKLIST_ITEM_NOT_FOUND' })
  async removeChecklistItem(
    @Request() req: any,
    @Param('id', todoIdPipe) id: string,
    @Param('itemId', itemIdPipe) itemId: string,
  ): Promise<void> {
    await this.checklistService().remove(req.user.userId, id, itemId);
  }

  @Post(':id/checklist/:itemId/move')
  @TodoWriteThrottle('checklist')
  @ApiResponse({ status: 429, description: 'Over 240 checklist writes per minute per user; Retry-After in seconds' })
  @HttpCode(200)
  @ApiOperation({ summary: 'Move a checklist item between its neighbours in the todo (owner only)' })
  @ApiParam({ name: 'id', description: 'The todo (UUID)' })
  @ApiParam({ name: 'itemId', description: 'The checklist item to move (UUID)' })
  @ApiBody({ type: MoveTodoDto })
  @ApiResponse({ status: 200, description: '{ item, order, renumbered }: order is the full ordered list of item ids of the todo' })
  @ApiResponse({ status: 400, description: 'VALIDATION_FAILED: neither neighbour, the same id twice, the item as its own neighbour, unknown fields' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 404, description: 'TODO_NOT_FOUND or CHECKLIST_ITEM_NOT_FOUND (item or neighbour not in this todo)' })
  moveChecklistItem(
    @Request() req: any,
    @Param('id', todoIdPipe) id: string,
    @Param('itemId', itemIdPipe) itemId: string,
    @Body() dto: MoveTodoDto,
  ) {
    return this.checklistService().move(req.user.userId, id, itemId, dto);
  }

  @Patch(':id/status')
  @ApiOperation({ summary: 'Update todo item status' })
  @ApiResponse({ status: 200, description: 'Status updated successfully' })
  @ApiResponse({ status: 404, description: 'Todo item not found' })
  @ApiResponse({ status: 400, description: 'Bad request' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  updateStatus(
    @Request() req: any,
    @Param('id', todoIdPipe) id: string,
    @Body() dto: UpdateTodoStatusDto,
  ) {
    return this.service.updateStatus(req.user.userId, id, dto.status, buildTodoSpecContext(req));
  }

  @Patch(':id/priority')
  @ApiOperation({ summary: 'Update todo item priority' })
  @ApiResponse({ status: 200, description: 'Priority updated successfully' })
  @ApiResponse({ status: 404, description: 'Todo item not found' })
  @ApiResponse({ status: 400, description: 'Bad request' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  updatePriority(
    @Request() req: any,
    @Param('id', todoIdPipe) id: string,
    @Body() dto: UpdateTodoPriorityDto,
  ) {
    return this.service.updatePriority(req.user.userId, id, dto.priority, buildTodoSpecContext(req));
  }

  @Delete(':id')
  @ApiOperation({ summary: 'Delete a todo item' })
  @ApiResponse({ status: 200, description: 'Todo item deleted successfully' })
  @ApiResponse({ status: 404, description: 'Todo item not found' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  remove(@Request() req: any, @Param('id', todoIdPipe) id: string) {
    return this.service.remove(req.user.userId, id);
  }
}
