import {Router} from 'express';
import * as statsController from '../controllers/stats.controller.js';
import * as authMiddleware from '../middleware/auth.middleware.js';
import {noCacheResponse} from '../middleware/cache.middleware.js';

const router = Router();

router.validRoutes = [
    '/api/v1/stats/series',
    '/api/v1/stats/series/:id'
];

const signedIn = [authMiddleware.verifyToken(), noCacheResponse()];

router.get('/', signedIn, statsController.listStats);
router.get('/:id', signedIn, statsController.getStat);

export default router;
