/** DTO 类型与行→DTO 映射（API 响应形状的单一出处）。 */
import type { NoteRow } from '../db/notesRepo.js';
import type { TagRow } from '../db/tagsRepo.js';

export interface TagDto {
  id: number;
  name: string;
  color: string | null;
  createdAt: number;
  updatedAt: number;
  noteCount?: number;
}

export interface NoteDto {
  id: number;
  title: string;
  body: string;
  pinned: boolean;
  archived: boolean;
  version: number;
  createdAt: number;
  updatedAt: number;
  deletedAt: number | null;
  tags: TagDto[];
}

export interface SearchHitDto extends NoteDto {
  snippet: string;
}

export function tagToDto(row: TagRow, noteCount?: number): TagDto {
  const dto: TagDto = {
    id: row.id,
    name: row.name,
    color: row.color,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  if (noteCount !== undefined) dto.noteCount = noteCount;
  return dto;
}

export function noteToDto(row: NoteRow, tags: TagRow[]): NoteDto {
  return {
    id: row.id,
    title: row.title,
    body: row.body,
    pinned: row.pinned === 1,
    archived: row.archived === 1,
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at,
    tags: tags.map((t) => tagToDto(t)),
  };
}
