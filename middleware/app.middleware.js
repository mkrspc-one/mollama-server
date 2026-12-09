import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import hpp from 'hpp';
import cors from 'cors';
import express from 'express';
import cookieParser from 'cookie-parser';
import logger, {requestLog} from '../utils/app.logger.js';
import jwt from 'jsonwebtoken';
import WebSocket from 'ws';
import redis from 'redis';
import {sanitizeObject} from '../utils/sanitize.js';

// Lazy-load Log model to prevent recompilation errors in Vitest
let Log = null;
async function getLogModel() {
    if (!Log) {
        const module = await import('../models/log.model.js');
        Log = module.default;
    }
    return Log;
}

// Wrapper for async route handlers
const asyncHandler = (fn) => (req, res, next) => {
    return Promise.resolve(fn(req, res, next)).catch((err) => {
        if (!err.statusCode) {
            // Use logger.error for unhandled errors in async routes
            logger.error('Async Handler Error:', {
                message: err.message,
                stack: err.stack,
                error: err
            });
        }
        next(err);
    });
};

// Create Redis client with default settings
const redisClient = redis.createClient({
    url: process.env.REDIS_URL,
    socket: {
        reconnectStrategy: (retries) => Math.min(retries * 50, 500)
    },
    disableClientInfo: true
});

// Redis event handlers
redisClient.on('connect', () => {
    // Keep emojis for startup logs as per requirements
    logger.info(`📡 Redis Client connected to Redis (default: localhost:6379)`);
});

redisClient.on('error', (err) => {
    logger.error(`${logger.safeColor(logger.colors.red)}[Redis Client]${logger.safeColor(logger.colors.reset)} Redis connection error:`, err);
});

// Auto-connect Redis (gracefully handle failures)
(async () => {
    try {
        await redisClient.connect();
        // Keep emojis for startup logs as per requirements
        logger.info(`🚀 Redis client connected in ${process.env.NODE_ENV} mode`);
    } catch (err) {
        // Keep emojis for startup logs as per requirements
        logger.warn(`⚠️ Redis not available - caching features will be disabled: ${err.message}`);
    }
})();

// Store all registered routes
const validRoutes = new Set();

// Define ANSI color codes for HTTP logging
const httpColors = {
    green: '\x1b[32m',
    cyan: '\x1b[36m',
    yellow: '\x1b[33m',
    red: '\x1b[31m',
    magenta: '\x1b[35m',
    gray: '\x1b[90m',
    reset: '\x1b[0m',
    bold: '\x1b[1m',
    dim: '\x1b[2m'
};

// Add icons for HTTP methods
const methodIcons = {
    GET: '\u{1F50D}',      // 🔍
    POST: '\u{1F4E4}',     // 📤
    PUT: '\u{1F4DD}',      // 📝
    DELETE: '\u{1F5D1}',   // 🗑️
    PATCH: '\u{1F527}',    // 🔧
    OPTIONS: '\u{1F4AC}',  // 💬
    WEBSOCKET: '\u{1F4F6}', // 📶
};

// Add icons for status codes
const statusIcons = (status) => {
    if (status >= 500) return '\u{1F525}'; // 🔥
    if (status >= 400) return '\u{26A0}\uFE0F'; // ⚠️
    if (status >= 300) return '\u{1F4A1}'; // 💡
    if (status >= 200) return '\u{2705}'; // ✅
    return '\u{1F535}'; // 🔵
};

/**
 * Format response time with color based on duration
 */
const formatResponseTime = (time) => {
    let color = httpColors.green; // Fast response (< 300ms)
    if (time > 1000) {
        color = httpColors.red; // Slow response (> 1000ms)
    } else if (time > 300) {
        color = httpColors.yellow; // Medium response (300-1000ms)
    }

    return `${color}${time.toFixed(2)}ms${httpColors.reset}`;
};

/**
 * Format URL with highlighting for API paths
 */
const formatUrl = (url) => {
    const parts = url.split('/');

    // Highlight API version and resource
    if (parts.length >= 3 && parts[1] === 'api') {
        // Format: /api/v1/resource/id
        const basePath = `/${parts[1]}/${parts[2]}`;
        const resource = parts[3] ? `/${httpColors.bold}${parts[3]}${httpColors.reset}` : '';
        const rest = parts.slice(4).join('/');
        const restPath = rest ? `/${httpColors.dim}${rest}${httpColors.reset}` : '';

        return `${httpColors.cyan}${basePath}${httpColors.reset}${resource}${restPath}`;
    }

    return `${httpColors.cyan}${url}${httpColors.reset}`;
};

/**
 * Format status code with color
 */
const formatStatus = (status) => {
    if (status >= 500) {
        return `${httpColors.red}${status}${httpColors.reset}`;
    } else if (status >= 400) {
        return `${httpColors.yellow}${status}${httpColors.reset}`;
    } else if (status >= 300) {
        return `${httpColors.cyan}${status}${httpColors.reset}`;
    } else if (status >= 200) {
        return `${httpColors.green}${status}${httpColors.reset}`;
    } else {
        return `${httpColors.gray}${status}${httpColors.reset}`;
    }
};

/**
 * Format HTTP method with color and icon
 */
const formatMethod = (method) => {
    const upperMethod = method.toUpperCase();
    const icon = methodIcons[upperMethod] || '';
    let color = httpColors.green;
    if (upperMethod === 'POST') color = httpColors.yellow;
    if (upperMethod === 'PUT') color = httpColors.cyan;
    if (upperMethod === 'DELETE') color = httpColors.red;
    if (upperMethod === 'PATCH') color = httpColors.magenta;
    if (upperMethod === 'WEBSOCKET') color = httpColors.magenta;
    return `${color}${icon} ${upperMethod}${httpColors.reset}`;
};

/**
 * Custom HTTP request logging middleware - simplified
 */
// What people write (chat messages, documents, notes, lessons) is kept out of the logs: each such field is logged as its length only.
const WRITTEN_FIELDS = new Set(['content', 'message', 'messages', 'text', 'thinking', 'attachments', 'memory', 'notes', 'draft', 'book', 'lessons', 'lesson', 'question', 'answer', 'instructions', 'prompt', 'comment', 'pairs']);
const withoutWritten = (value, keep = null, depth = 0) => {
    if (!value || typeof value !== 'object' || depth > 6) return value;
    if (Array.isArray(value)) return value.slice(0, 50).map((item) => withoutWritten(item, null, depth + 1));
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key,
        WRITTEN_FIELDS.has(key) && key !== keep && item != null
            ? `[${typeof item === 'string' ? item.length + ' characters' : Array.isArray(item) ? item.length + ' items' : typeof item} not logged]`
            : withoutWritten(item, null, depth + 1)]));
};

const createHttpLogger = () => {
    return async (req, res, next) => {
        const startHrTime = process.hrtime();

        // Capture request body for logging
        let requestBody = null;
        if (req.body && Object.keys(req.body).length > 0) {
            requestBody = withoutWritten(sanitizeObject(req.body));
        }

        // Capture important request headers
        const requestHeaders = {};
        const allowedHeaders = ['content-type', 'accept', 'user-agent', 'origin', 'referer', 'x-requested-with'];
        allowedHeaders.forEach(header => {
            if (req.headers[header]) {
                requestHeaders[header] = req.headers[header];
            }
        });
        // Use lazy-loaded Log model to determine operation type
        const LogModel = await getLogModel();
        requestHeaders['x-operation-type'] = LogModel.determineOperationType(req.method);

        // Override res.json to capture response data; the log record keeps as much of it as fits (createLog)
        const originalJson = res.json;
        let responseBody = null;
        res.json = function (data) {
            responseBody = data;
            return originalJson.call(this, data);
        };
        const logStore = {notes: [], id: null};

        // Override res.end to capture final response
        const originalEnd = res.end;
        res.end = function (...args) {
            const elapsedHrTime = process.hrtime(startHrTime);
            const elapsedTimeInMs = elapsedHrTime[0] * 1000 + elapsedHrTime[1] / 1000000;

            const url = req.originalUrl || req.url;
            const method = formatMethod(req.method);
            const status = formatStatus(res.statusCode);
            const statusIcon = statusIcons(res.statusCode);
            const responseTime = formatResponseTime(elapsedTimeInMs);
            const formattedUrl = formatUrl(url);

            // Create beautiful console message
            const consoleLogMessage = `${method} ${formattedUrl} ${status} ${statusIcon} ${responseTime}`;

            // Capture response headers
            const responseHeaders = {};
            const allowedResponseHeaders = ['content-type', 'content-length', 'cache-control', 'x-cache', 'x-cache-status'];
            allowedResponseHeaders.forEach(header => {
                if (res.getHeader(header)) {
                    responseHeaders[header] = res.getHeader(header);
                }
            });

            // Prepare metadata for database logging
            const logData = {
                method: req.method,
                url: url,
                statusCode: res.statusCode,
                responseTime: elapsedTimeInMs,
                ip: req.ip || req.connection.remoteAddress,
                userAgent: req.get('User-Agent'),
                userId: req.user ? req.user.id : null,
                requestBody: requestBody,
                responseBody: withoutWritten(responseBody, 'message'),
                requestHeaders: Object.keys(requestHeaders).length > 0 ? requestHeaders : undefined,
                responseHeaders: Object.keys(responseHeaders).length > 0 ? responseHeaders : undefined,
                contentType: res.getHeader('content-type'),
                contentLength: res.getHeader('content-length') ? parseInt(res.getHeader('content-length')) : undefined,
                logStore
            };

            // Log the beautiful HTTP message with database ObjectId
            logger.http(consoleLogMessage, logData);

            // Verbose logging is now handled directly in appLogger.http() method
            // No need for separate logger.data() calls here anymore

            // Handle cache invalidation
            try {
                if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && res.statusCode >= 200 && res.statusCode < 300) {
                    let entityType = 'unknown';
                    let entityId = null;

                    if (url.includes('/api/v1/users/')) {
                        entityType = 'user';
                        const userMatch = url.match(/\/api\/v1\/users\/([^\/]+)/);
                        entityId = userMatch ? userMatch[1] : null;
                    } else if (url.includes('/api/v1/auth/')) {
                        entityType = 'auth';
                        entityId = req.user ? req.user.id : null;
                    }

                    if (entityType !== 'unknown') {
                        import('./cache.middleware.js')
                            .then(({invalidateEntityCache}) => {
                                if (invalidateEntityCache) {
                                    invalidateEntityCache(entityType, entityId, req.user ? req.user.id : null);
                                }
                            })
                            .catch(() => {});
                    }
                }
            } catch (error) {
                // Swallow cache invalidation errors to avoid affecting response lifecycle
            }

            originalEnd.apply(this, args);
        };

        // Everything this request leads to runs inside its log store, so its warnings land on its record.
        requestLog.run(logStore, next);
    };
};

/**
 * Register routes for validation
 * @param {Array<string>} routes - Array of route paths
 */
const registerRoutes = (routes) => {    // Add starting message with emoji for startup
    logger.info(`⚙️ Registering API routes...`);

    routes.forEach(route => validRoutes.add(route));

    // Add completion message with emoji for startup
    logger.info(`✅  API routes registered.`);
};

/**
 * Helper function to check if a path matches a route pattern
 * @param {string} path - The requested path
 * @param {string} pattern - The route pattern (may contain :param)
 * @returns {boolean} - True if path matches pattern
 */
const matchRoute = (path, pattern) => {
    // Convert pattern to regex by replacing :param with [^/]+
    const regexPattern = pattern.replace(/:[^/]+/g, '[^/]+');
    const regex = new RegExp(`^${regexPattern}(?:/.*)?$`);
    return regex.test(path);
};

/**
 * Middleware to validate routes
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 * @param {Function} next - Next middleware function
 */
const validateRoute = (req, res, next) => {
    // A query string is not part of the route: /a/:id/b?x=1 is the route /a/:id/b.
    const path = String(req.originalUrl || '').split('?')[0];

    // Skip validation for health checks and root paths
    if (path === '/health' || path === '/api/v1/health' || path === '/') {
        return next();
    }

    // Check if the route or a parent route is valid
    let isValid = false;
    let matchedRoute = null;

    for (const route of validRoutes) {
        // Check if path starts with a registered route (for simple routes)
        // or matches the pattern (for parameterized routes)
        if (path.startsWith(route) || matchRoute(path, route)) {
            isValid = true;
            matchedRoute = route;
            break;
        }
    }

    if (isValid) {
        // Route is valid - continue to next middleware
        return next();
    }

    // Invalid route - send immediate 404 response to prevent hanging
    logger.warn(`${logger.safeColor(logger.colors.yellow)}[Route Validation]${logger.safeColor(logger.colors.reset)} Invalid route requested: ${path}`, {
        ip: req.ip || req.connection.remoteAddress,
        method: req.method,
        url: req.originalUrl,
        userAgent: req.get('User-Agent')
    });

    // Send proper JSON response immediately
    return res.status(404).json({
        success: false,
        message: `Can't find ${req.originalUrl} on this server!`
    });
};

/**
 * Setup logging for development/test environments
 */
const setupLogging = (app) => {
    // Apply our custom HTTP request logging middleware
    app.use(createHttpLogger());
};

/**
 * Setup security middleware for all environments
 */
const setupSecurity = (app) => {

    // Set security HTTP headers (always enabled)
    app.use(helmet({}));

    // Prevent parameter pollution (always enabled)
    app.use(hpp());
    // Get rate limiting configuration from environment variables
    const rateLimitWindowMs = parseInt(process.env.RATE_LIMIT_WINDOW_MS);
    const rateLimitMaxRequests = parseInt(process.env.RATE_LIMIT_MAX_REQUESTS);
    const rateLimitAuthWindowMs = parseInt(process.env.RATE_LIMIT_AUTH_WINDOW_MS);
    const rateLimitAuthMaxRequests = parseInt(process.env.RATE_LIMIT_AUTH_MAX_REQUESTS);

    // General rate limiting using environment configuration
    const limiter = rateLimit({
        windowMs: rateLimitWindowMs,
        max: rateLimitMaxRequests,
        message: {
            success: false,
            message: 'Too many requests from this IP, please try again later'
        },
        standardHeaders: true,
        legacyHeaders: false,
        handler: (req, res) => {
            logger.warn(`${logger.safeColor(logger.colors.yellow)}[Rate Limit]${logger.safeColor(logger.colors.reset)} Rate limit exceeded for IP: ${req.ip}`, {
                ip: req.ip,
                method: req.method,
                url: req.originalUrl,
                windowMs: rateLimitWindowMs,
                maxRequests: rateLimitMaxRequests
            });

            res.status(429).json({
                success: false,
                message: 'Too many requests from this IP, please try again later'
            });
        }
    });
    app.use('/api', limiter);

    // Auth rate limiting using environment configuration
    const authLimiter = rateLimit({
        windowMs: rateLimitAuthWindowMs,
        max: rateLimitAuthMaxRequests,
        message: {
            success: false,
            message: 'Too many auth attempts from this IP, please try again later'
        },
        standardHeaders: true,
        legacyHeaders: false,
        handler: (req, res) => {
            logger.warn(`${logger.safeColor(logger.colors.yellow)}[Auth Rate Limit]${logger.safeColor(logger.colors.reset)} Auth rate limit exceeded for IP: ${req.ip}`, {
                ip: req.ip,
                method: req.method,
                url: req.originalUrl,
                windowMs: rateLimitAuthWindowMs,
                maxRequests: rateLimitAuthMaxRequests
            });

            res.status(429).json({
                success: false,
                message: 'Too many auth attempts from this IP, please try again later'
            });
        }
    });
    app.use('/api/v1/auth/', authLimiter);

    const envType = process.env.NODE_ENV;
    logger.info(`🛡️ ${envType} mode: Security middleware enabled with configurable rate limits (General: ${rateLimitMaxRequests}/${rateLimitWindowMs}ms, Auth: ${rateLimitAuthMaxRequests}/${rateLimitAuthWindowMs}ms)`);
};

/**
 * Setup CORS configuration
 */
const setupCors = (app) => {
    // Validate that ALLOWED_ORIGINS is properly configured
    if (!process.env.ALLOWED_ORIGINS) {
        logger.error('FATAL: ALLOWED_ORIGINS environment variable is not set. Server cannot start without explicit CORS configuration.');
        process.exit(1);
    }

    const getAllowedOrigins = () => {
        const envOrigins = process.env.ALLOWED_ORIGINS;
        if (!envOrigins || envOrigins.trim() === '') {
            logger.error('FATAL: ALLOWED_ORIGINS is empty. Server requires explicit origin configuration.');
            process.exit(1);
        }
        return envOrigins.split(',').map(origin => origin.trim()).filter(origin => origin.length > 0);
    };

    const allowedOrigins = getAllowedOrigins();
    const corsOptions = {
        origin: (origin, callback) => {
            // Allow requests with no origin (like health checks from Render)
            if (!origin) {
                return callback(null, true);
            }
            
            // Allow explicitly configured origins
            if (allowedOrigins.includes(origin)) {
                return callback(null, true);
            }

            // Reject unauthorized origins with proper logging
            logger.warn(`CORS: Rejecting request from unauthorized origin: ${origin}`);
            return callback(null, false);
        },
        credentials: true,
        methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH'],
        allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'X-CSRF-Token', 'x-csrf-token', 'Accept', 'Origin', 'X-Mollama-Device'],
        exposedHeaders: ['Set-Cookie'],
        optionsSuccessStatus: 200, // For legacy browser support
        preflightContinue: false, // Pass control to next handler after preflight
        maxAge: 86400 // Cache preflight for 24 hours
    };    // Enable CORS before any routes
    app.use(cors(corsOptions));

    // Keep emojis for startup logs as per requirements
    logger.info(`🌐 CORS configured for ${process.env.NODE_ENV} environment with ${allowedOrigins.length} allowed origins`);
    logger.info(`📱 Mobile app requests (no-origin) are allowed`);
};

/**
 * Parse string size format to bytes
 * @param {string} sizeStr - Size string (e.g., '1mb', '500kb')
 * @returns {number} Size in bytes
 */
function parseSize(sizeStr) {
    const units = {
        b: 1,
        kb: 1024,
        mb: 1024 * 1024,
        gb: 1024 * 1024 * 1024
    };

    const match = sizeStr.toLowerCase().match(/^(\d+(?:\.\d+)?)\s*([a-z]+)$/);

    if (!match) {
        return parseInt(sizeStr) || 1048576; // Default to 1MB if parsing fails
    }

    const size = parseFloat(match[1]);
    const unit = match[2];

    return Math.floor(size * (units[unit] || units.mb));
}

/**
 * Create middleware that limits request body size
 * @param {string|number} maxSize - Maximum size in bytes or string (e.g., '1mb')
 * @returns {Function} Express middleware
 */
const limitPayloadSize = (maxSize = '1mb') => {
    // Convert string size to bytes
    const bytes = typeof maxSize === 'string'
        ? parseSize(maxSize)
        : maxSize;

    return (req, res, next) => {
        // Get content length from headers
        const contentLength = req.headers['content-length'];

        if (contentLength && parseInt(contentLength) > bytes) {
            // Log the rejection
            logger.warn(`${logger.safeColor(logger.colors.yellow)}[App Middleware]${logger.safeColor(logger.colors.reset)} Request payload too large: ${contentLength} bytes (limit: ${bytes} bytes)`, {
                ip: req.ip,
                method: req.method,
                url: req.originalUrl,
                contentLength,
                maxSize: bytes
            });

            // Return 413 Payload Too Large immediately
            return res.status(413).json({
                success: false,
                message: `Request payload size (${contentLength} bytes) exceeds the limit (${bytes} bytes)`
            });
        }

        next();
    };
};

/**
 * Create middleware that sets request timeout to prevent hanging
 * @param {number} timeoutMs - Timeout in milliseconds (default: 30 seconds)
 * @returns {Function} Express middleware
 */
const requestTimeout = (timeoutMs = 30000) => {
    return (req, res, next) => {
        // Set response timeout
        res.setTimeout(timeoutMs, () => {
            if (!res.headersSent) {
                logger.warn(`${logger.safeColor(logger.colors.red)}[Request Timeout]${logger.safeColor(logger.colors.reset)} Request timed out after ${timeoutMs}ms`, {
                    ip: req.ip,
                    method: req.method,
                    url: req.originalUrl,
                    timeout: timeoutMs
                });

                res.status(408).json({
                    success: false,
                    message: 'Request timeout - the server took too long to respond'
                });
            }
        });

        next();
    };
};

// A signed message is checked against the bytes that were sent, so those are kept.
const SIGNED_BODY_ROUTES = ['/api/v1/billing/stripe'];
const keepSignedBody = (req, res, buffer) => {
    if (SIGNED_BODY_ROUTES.includes(req.originalUrl.split('?')[0])) req.rawBody = Buffer.from(buffer);
};

/**
 * Setup all middleware for the application
 * @param {Object} app - Express application
 * @returns {Promise<void>}
 */
const setupMiddleware = async (app) => {
    // Setup request timeout first to prevent hanging requests
    app.use(requestTimeout(30000)); // 30 second timeout

    // Setup CORS next
    setupCors(app);

    const maxRequestSize = process.env.MAX_REQUEST_SIZE;

    // Apply explicit payload size limiting middleware
    app.use(limitPayloadSize(maxRequestSize));

    // Body parsers with size limits for security - skip multipart for file uploads
    app.use((req, res, next) => {
        // Skip JSON parsing for multipart/form-data requests (file uploads)
        const contentType = req.get('content-type') || '';
        
        if (contentType.startsWith('multipart/form-data')) {
            return next();
        }
        return express.json({limit: maxRequestSize, verify: keepSignedBody})(req, res, next);
    });
    app.use(express.urlencoded({extended: true, limit: maxRequestSize})); // Parses URL-encoded data with size limit
    // Express 5 leaves req.body undefined when a request has no body; the handlers were written for an empty object.
    app.use((req, res, next) => {
        req.body ??= {};
        next();
    });

    // Cookie parser for authentication token cookies
    app.use(cookieParser());

    // Setup security features
    setupSecurity(app);
    
    // Setup request logging
    setupLogging(app);

};

/**
 * Handle 404 errors for undefined routes - final catch-all
 */
const handleUndefinedRoutes = (app) => {
    app.use((req, res, next) => {
        // Check if response has already been sent to prevent multiple responses
        if (res.headersSent) {
            return next();
        }

        // Log the undefined route access attempt
        logger.warn(`${logger.safeColor(logger.colors.yellow)}[Undefined Route]${logger.safeColor(logger.colors.reset)} 404 - Route not found: ${req.originalUrl}`, {
            ip: req.ip || req.connection.remoteAddress,
            method: req.method,
            url: req.originalUrl,
            userAgent: req.get('User-Agent')
        });

        // Ensure proper headers and send immediate JSON response
        res.status(404)
            .set('Content-Type', 'application/json')
            .json({
                success: false,
                message: `Can't find ${req.originalUrl} on this server!`
            });
    });
};

/**
 * Notification service: one WebSocket per signed-in browser tab on /notifications.
 * Everything the server reports to a user goes through here, so a page never
 * raises the same notice twice.
 */
class NotificationService {
    constructor() {
        this.connections = new Map(); // userId -> Set of WebSocket connections
        this.userSessions = new Map(); // userId -> user info
    }

    initialize() {
        logger.info('🔔 Notification service initialized on /notifications path');
    }

    async handleConnection(ws, req) {
        try {
            const url = new URL(req.url, `http://${req.headers.host}`);
            const token = url.searchParams.get('token') || req.headers.authorization?.replace('Bearer ', '');

            if (!token) {
                ws.close(1008, 'Authentication token required');
                return;
            }

            const decoded = jwt.verify(token, process.env.ACCESS_TOKEN_SECRET);
            const userId = String(decoded.id);

            if (!this.connections.has(userId)) {
                this.connections.set(userId, new Set());
            }
            this.connections.get(userId).add(ws);
            this.userSessions.set(userId, { id: userId, username: decoded.username, roles: decoded.roles || [], connectedAt: new Date() });

            ws.on('close', () => this.removeConnection(userId, ws));
            ws.on('message', (data) => this.handleMessage(userId, ws, data));

            this.sendToConnection(ws, {
                type: 'connection:established',
                data: { userId, timestamp: new Date().toISOString() }
            });
        } catch (error) {
            if (error.name === 'JsonWebTokenError' || error.name === 'TokenExpiredError') {
                logger.warn('Invalid JWT token for notification WebSocket', { error: error.message });
                ws.close(1008, 'Invalid authentication token');
            } else {
                logger.error('Notification WebSocket authentication failed:', error);
                ws.close(1008, 'Authentication failed');
            }
        }
    }

    handleMessage(userId, ws, data) {
        try {
            const message = JSON.parse(data);
            if (message.type === 'ping') this.sendToConnection(ws, { type: 'pong', timestamp: new Date().toISOString() });
        } catch (error) {
            logger.error('Error handling WebSocket message:', error);
        }
    }

    removeConnection(userId, ws) {
        const userConnections = this.connections.get(userId);
        if (userConnections) {
            userConnections.delete(ws);
            if (userConnections.size === 0) {
                this.connections.delete(userId);
                this.userSessions.delete(userId);
            }
        }
    }

    sendToUser(userId, notification) {
        const userConnections = this.connections.get(String(userId));
        if (userConnections && userConnections.size > 0) {
            userConnections.forEach((ws) => this.sendToConnection(ws, notification));
            return true;
        }
        return false;
    }

    sendToUsers(userIds, notification) {
        return [...new Set(userIds.map(String))].reduce((count, userId) => (this.sendToUser(userId, notification) ? count + 1 : count), 0);
    }

    sendToConnection(ws, notification) {
        try {
            if (ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({ ...notification, timestamp: notification.timestamp || new Date().toISOString() }));
            }
        } catch (error) {
            logger.error('Error sending WebSocket notification:', error);
        }
    }

    /**
     * Tell users about something the server did.
     * data.message and data.level ('success', 'info', 'warning', 'error') are shown as a notice;
     * an event without a message is for pages that listen for it.
     */
    notify(userIds, eventType, data = {}) {
        const recipients = [...new Set([].concat(userIds).filter(Boolean).map(String))];
        this.keep(recipients, eventType, data);
        return this.sendToUsers(recipients, { type: eventType, data });
    }

    /**
     * Everyone who holds one of the roles, signed in or not.
     */
    async notifyRole(roles, eventType, data = {}) {
        try {
            const { default: User } = await import('../models/user.model.js');
            const holders = await User.find({ roles: { $in: [].concat(roles) } }).select('_id');
            return this.notify(holders.map((holder) => holder.id), eventType, data);
        } catch (error) {
            logger.error('Role notification failed:', error);
            return 0;
        }
    }

    /**
     * Everyone connected now. alsoKeepFor names people who should find it later even if they are away.
     */
    broadcast(eventType, data = {}, alsoKeepFor = []) {
        const connected = [...this.connections.keys()];
        this.keep([...new Set([...connected, ...[].concat(alsoKeepFor).filter(Boolean).map(String)])], eventType, data);
        return this.sendToUsers(connected, { type: eventType, data });
    }

    /**
     * Notices with a message are kept so they can be read later. Signals without one are not.
     */
    async keep(userIds, eventType, data = {}) {
        if (!data.message || userIds.length === 0) return;
        try {
            const { default: Notification } = await import('../models/notification.model.js');
            await Notification.insertMany(userIds.map((user) => ({
                user,
                type: eventType,
                level: data.level,
                title: data.title || '',
                message: String(data.message).slice(0, 500),
                path: data.path || null
            })), { ordered: false });
        } catch (error) {
            logger.warn('Notification could not be kept', { type: eventType, error: error.message });
        }
    }

    shutdown() {
        this.connections.forEach((sockets) => sockets.forEach((ws) => {
            try {
                ws.terminate();
            } catch {
                return;
            }
        }));
        this.connections.clear();
        this.userSessions.clear();
        logger.info('🔔 Notification service shut down');
    }
}

let notificationService = null;
const getNotificationService = () => {
    if (!notificationService) notificationService = new NotificationService();
    return notificationService;
};

export {
    getNotificationService,
    setupMiddleware,
    registerRoutes,
    validateRoute,
    handleUndefinedRoutes,
    setupSecurity,
    setupLogging,
    setupCors,
    redisClient,
    limitPayloadSize,
    requestTimeout,
    sanitizeObject,
    asyncHandler
};
