import type { Response } from 'express';
import { z } from 'zod';
import { ApiSuccessSchema } from '@dm/shared';
import type { ShareCreate, ShareUpdate } from '@dm/shared';
import { asyncHandler } from '../utils/asyncHandler.js';
import type { AuthRequest } from '../middleware/auth.js';
import * as service from '../services/share.service.js';
import * as streamService from '../services/file-stream.service.js';

export const list = asyncHandler(async (req: AuthRequest, res: Response) => {
  const data = await service.listShares(req.userId!);
  res.json(
    ApiSuccessSchema(z.unknown()).parse({
      success: true,
      data,
      timestamp: new Date().toISOString(),
    }),
  );
});

export const create = asyncHandler(async (req: AuthRequest, res: Response) => {
  const data = await service.createShare(req.userId!, req.body as ShareCreate);
  res
    .status(201)
    .json(
      ApiSuccessSchema(z.unknown()).parse({
        success: true,
        data,
        timestamp: new Date().toISOString(),
      }),
    );
});

export const update = asyncHandler(async (req: AuthRequest, res: Response) => {
  const id = Number(req.params.id);
  const data = await service.updateShare(id, req.userId!, req.body as ShareUpdate);
  res.json(
    ApiSuccessSchema(z.unknown()).parse({
      success: true,
      data,
      timestamp: new Date().toISOString(),
    }),
  );
});

// 公开分享：无需登录，仅凭 token
export const publicInfo = asyncHandler(async (req, res: Response) => {
  const password = typeof req.query.password === 'string' ? req.query.password : undefined;
  const data = await service.getPublicShare(String(req.params.token), password);
  res.json({ success: true, data, timestamp: new Date().toISOString() });
});

export const publicUnlock = asyncHandler(async (req, res: Response) => {
  const body = req.body as { password?: string };
  const data = await service.getPublicShare(String(req.params.token), body?.password);
  res.json({ success: true, data, timestamp: new Date().toISOString() });
});

export const publicDownload = asyncHandler(async (req, res: Response) => {
  const body = req.body as { password?: string };
  const { fileId, userId } = await service.authorizePublicDownload(String(req.params.token), body?.password);
  await streamService.streamFileContent(fileId, userId, res);
});

export const remove = asyncHandler(async (req: AuthRequest, res: Response) => {
  const id = Number(req.params.id);
  await service.deleteShare(id, req.userId!);
  res.json(
    ApiSuccessSchema(z.unknown()).parse({
      success: true,
      data: { success: true },
      timestamp: new Date().toISOString(),
    }),
  );
});
