import { Router } from 'express';
import * as ctrl from '../controllers/share.controller.js';

const router = Router();

// 公开分享：仅凭 token 访问，不挂 auth / CSRF（无 Cookie 会话可被利用）
router.get('/:token', ctrl.publicInfo);
router.post('/:token', ctrl.publicUnlock);
router.post('/:token/download', ctrl.publicDownload);

export default router;
