import { Router } from 'express';
import * as aiController from '../controllers/ai.controller.js';
import * as authMiddleware from '../middleware/auth.middleware.js';
import { RIGHTS } from '../config/rights.js';
import { noCacheResponse } from '../middleware/cache.middleware.js';
import { validateRequest } from '../middleware/validation.middleware.js';
import { deviceSchemas, modelSchemas, chatSchemas, promptSchemas, guideSchemas, toolSchemas, providerSchemas, skillSchemas, trainingSchemas, rentalSchemas, fileSearchSchemas, arenaSchemas, labSchemas } from '../models/ai.model.js';

const router = Router();

router.validRoutes = [
    '/api/v1/devices',
    '/api/v1/devices/:id',
    '/api/v1/devices/:id/detect',
    '/api/v1/devices/link',
    '/api/v1/devices/memory',
    '/api/v1/devices/:id/memory',
    '/api/v1/devices/pools',
    '/api/v1/trainings',
    '/api/v1/trainings/base',
    '/api/v1/trainings/plan',
    '/api/v1/trainings/models',
    '/api/v1/trainings/hub-key',
    '/api/v1/trainings/merge',
    '/api/v1/trainings/:id',
    '/api/v1/trainings/:id/stop',
    '/api/v1/lab',
    '/api/v1/lab/book',
    '/api/v1/lab/helper-terms',
    '/api/v1/lab/:id',
    '/api/v1/lab/:id/write',
    '/api/v1/lab/:id/write/stop',
    '/api/v1/lab/:id/lessons/:lesson',
    '/api/v1/lab/:id/train',
    '/api/v1/lab/:id/exam',
    '/api/v1/lab/:id/exam/pick',
    '/api/v1/lab/:id/result',
    '/api/v1/rentals',
    '/api/v1/rentals/cards',
    '/api/v1/rentals/compare',
    '/api/v1/rentals/:id/end',
    '/api/v1/rentals/:id/extend',
    '/api/v1/devices/pools/check',
    '/api/v1/devices/:id/pool',
    '/api/v1/devices/:id/installs',
    '/api/v1/allowances',
    '/api/v1/allowances/chats',
    '/api/v1/devices/:id/pause',
    '/api/v1/devices/:id/resume',
    '/api/v1/devices/:id/shares',
    '/api/v1/devices/:id/shares/:user',
    '/api/v1/settings',
    '/api/v1/settings/test-connection',
    '/api/v1/setup/status',
    '/api/v1/models',
    '/api/v1/models/running',
    '/api/v1/models/show',
    '/api/v1/models/delete',
    '/api/v1/models/create',
    '/api/v1/models/update',
    '/api/v1/models/unload',
    '/api/v1/models/load',
    '/api/v1/models/scores',
    '/api/v1/specialists/:id/models',
    '/api/v1/specialists/:id/local',
    '/api/v1/models/pull',
    '/api/v1/models/downloads',
    '/api/v1/models/downloads/stream',
    '/api/v1/models/downloads/cancel',
    '/api/v1/catalogue',
    '/api/v1/huggingface',
    '/api/v1/huggingface/files',
    '/api/v1/devices/:id/catalogue',
    '/api/v1/devices/:id/recommended',
    '/api/v1/skills',
    '/api/v1/skills/:id',
    '/api/v1/skills/:id/file',
    '/api/v1/chats',
    '/api/v1/chats/:id',
    '/api/v1/chats/:id/messages',
    '/api/v1/chats/:id/permission',
    '/api/v1/chats/:id/saves/:saveId',
    '/api/v1/chats/:id/assets/:assetId',
    '/api/v1/chats/:id/saves/:saveId/files/:index',
    '/api/v1/chats/:id/reply',
    '/api/v1/chats/:id/live',
    '/api/v1/chats/:id/stop',
    '/api/v1/chats/:id/attachments',
    '/api/v1/chats/:id/attachments/:attachmentId',
    '/api/v1/chats/:id/export',
    '/api/v1/prompts',
    '/api/v1/guide',
    '/api/v1/activity',
    '/api/v1/usage',
    '/api/v1/guide/seen',
    '/api/v1/prompts/:id',
    '/api/v1/files/browse',
    '/api/v1/files/text',
    '/api/v1/files/save',
    '/api/v1/files/remote',
    '/api/v1/files/save-address',
    '/api/v1/file-search',
    '/api/v1/arena/projects',
    '/api/v1/arena/templates',
    '/api/v1/arena/projects/:id/estimate',
    '/api/v1/arena/runs/:id/files',
    '/api/v1/arena/runs/:id/files/save',
    '/api/v1/arena/runs/:id/steps/:step/answer',
    '/api/v1/arena/runs/:id/steps/:step/replay',
    '/api/v1/arena/runs/:id/changes/:n/undo',
    '/api/v1/arena/projects/:id',
    '/api/v1/arena/projects/:id/runs',
    '/api/v1/arena/runs/:id',
    '/api/v1/arena/runs/:id/stop',
    '/api/v1/arena/runs/:id/notes',
    '/api/v1/file-search/estimate',
    '/api/v1/file-search/check',
    '/api/v1/local-folders',
    '/api/v1/local-folders/:device/:key',
    '/api/v1/providers',
    '/api/v1/providers/:id',
    '/api/v1/providers/:id/check',
    '/api/v1/providers/:id/cloud',
    '/api/v1/tools/catalogue',
    '/api/v1/tools/servers',
    '/api/v1/tools/servers/:id',
    '/api/v1/tools/servers/:id/check',
    '/api/v1/tools/servers/:id/sign-in',
    '/api/v1/tools/callback'
];

const signedIn = [aiController.requireDatabase, authMiddleware.verifyToken(), authMiddleware.checkPermission(RIGHTS.USE_MODELS), noCacheResponse(), aiController.useDevice];
const manager = [aiController.requireDatabase, authMiddleware.verifyToken(), authMiddleware.checkPermission(RIGHTS.MANAGE_MODELS), noCacheResponse(), aiController.useDevice];
// Removing or downloading a model goes only to the computer the request names.
const confirmed = [...manager.slice(0, -1), aiController.ownerOnly('header', 'query'), aiController.useNamedDevice];
const withDeviceId = validateRequest(deviceSchemas.deviceId, 'params');
// A computer shared with a person is theirs to chat on only: managing it is refused with NOT_YOUR_COMPUTER.
const ownedId = aiController.ownerOnly('params');
const ownedTarget = aiController.ownerOnly('header', 'query');
const ownedNamed = aiController.ownerOnly('query', 'body');

router.use('/devices', aiController.announceChanges('device:changed'));
router.use('/models', aiController.announceChanges('models:changed', ['/load']));
router.use('/chats', aiController.announceChanges('chat:changed'));

router.get('/devices', ...signedIn, aiController.listDevices);
router.get('/devices/memory', ...signedIn, aiController.listMemory);
router.post('/devices/:id/memory', ...signedIn, withDeviceId, ownedId, validateRequest(deviceSchemas.memory), aiController.freeMemory);
router.get('/devices/pools', ...signedIn, aiController.listPools);
router.post('/devices/pools/check', ...signedIn, aiController.checkPools);
router.post('/devices/link', ...signedIn, validateRequest(deviceSchemas.link), aiController.linkDevice);
router.delete('/devices/:id', ...signedIn, withDeviceId, ownedId, aiController.unlinkDevice);
router.get('/devices/:id', ...signedIn, withDeviceId, aiController.getDevice);
router.put('/devices/:id', ...manager, withDeviceId, ownedId, validateRequest(deviceSchemas.updateDevice), aiController.updateDevice);
router.post('/devices/:id/detect', ...manager, withDeviceId, ownedId, aiController.detectDevice);
router.put('/devices/:id/pool', ...signedIn, withDeviceId, ownedId, validateRequest(deviceSchemas.pool), aiController.setPoolRole);
router.put('/devices/:id/installs', ...signedIn, withDeviceId, ownedId, validateRequest(deviceSchemas.installs), aiController.setInstalls);
router.get('/allowances', ...signedIn, aiController.listAllowances);
router.put('/allowances', ...signedIn, validateRequest(deviceSchemas.allowances), aiController.setAllowances);
router.delete('/allowances/chats', ...signedIn, aiController.forgetChatAllowances);
router.post('/devices/:id/pause', ...signedIn, withDeviceId, ownedId, aiController.pauseDevice);
router.post('/devices/:id/resume', ...signedIn, withDeviceId, ownedId, aiController.resumeDevice);
router.get('/devices/:id/shares', ...signedIn, withDeviceId, aiController.listShares);
router.post('/devices/:id/shares', ...signedIn, withDeviceId, validateRequest(deviceSchemas.share), aiController.addShare);
router.delete('/devices/:id/shares/:user', ...signedIn, validateRequest(deviceSchemas.shareId, 'params'), aiController.removeShare);

router.get('/settings', ...signedIn, aiController.readSettings);
router.put('/settings', ...manager, validateRequest(deviceSchemas.updateSettings), aiController.updateSettings);
router.post('/settings/test-connection', ...manager, validateRequest(deviceSchemas.testConnection), aiController.testConnection);

router.get('/setup/status', ...signedIn, aiController.getSetupStatus);

const named = validateRequest(modelSchemas.named);

router.get('/models', ...signedIn, aiController.listModels);
router.get('/models/running', ...signedIn, aiController.listRunning);
router.post('/models/show', ...signedIn, named, aiController.showModel);
router.post('/models/delete', ...confirmed, named, aiController.deleteModel);
router.post('/models/unload', ...manager, ownedTarget, named, aiController.unloadModel);
router.post('/models/load', ...signedIn, validateRequest(modelSchemas.load), aiController.loadModel);
router.post('/models/scores', ...signedIn, validateRequest(modelSchemas.scores), aiController.getModelScores);
router.get('/specialists/:id/models', ...signedIn, validateRequest(modelSchemas.specialistModels, 'query'), aiController.listSpecialistModels);
router.get('/specialists/:id/local', ...signedIn, aiController.localSpecialistPlan);
router.post('/specialists/:id/local', ...signedIn, aiController.localSpecialistSetUp);
router.post('/models/create', ...manager, ownedTarget, validateRequest(modelSchemas.create), aiController.createModel);
router.post('/models/update', ...manager, ownedTarget, validateRequest(modelSchemas.update), aiController.updateModel);

router.post('/models/pull', ...confirmed, named, aiController.startDownload);
router.get('/models/downloads', ...signedIn, aiController.listDownloads);
router.get('/models/downloads/stream', ...signedIn, aiController.streamDownloads);
router.post('/models/downloads/cancel', ...manager, ownedTarget, validateRequest(modelSchemas.downloadAction), aiController.changeDownload);

router.get('/catalogue', noCacheResponse(), validateRequest(modelSchemas.catalogueQuery, 'query'), aiController.getPublicCatalogue);
router.get('/huggingface', ...signedIn, validateRequest(modelSchemas.hubSearch, 'query'), aiController.searchHub);
router.get('/huggingface/files', ...signedIn, ownedNamed, validateRequest(modelSchemas.hubFiles, 'query'), aiController.listHubFiles);
router.get('/devices/:id/catalogue', ...signedIn, withDeviceId, ownedId, validateRequest(modelSchemas.catalogueQuery, 'query'), aiController.getDeviceCatalogue);
router.get('/devices/:id/recommended', ...signedIn, withDeviceId, ownedId, aiController.getDeviceRecommended);

const withChatId = validateRequest(chatSchemas.chatId, 'params');

router.get('/skills', ...signedIn, aiController.listSkills);
router.post('/skills', ...signedIn, validateRequest(skillSchemas.add), aiController.addSkill);
router.get('/skills/:id', ...signedIn, validateRequest(skillSchemas.skillId, 'params'), aiController.readSkill);
router.get('/skills/:id/file', ...signedIn, validateRequest(skillSchemas.skillId, 'params'), validateRequest(skillSchemas.file, 'query'), aiController.readSkillFile);
router.delete('/skills/:id', ...signedIn, validateRequest(skillSchemas.skillId, 'params'), aiController.removeSkill);
router.get('/chats', ...signedIn, validateRequest(chatSchemas.list, 'query'), aiController.listChats);
router.post('/chats', ...signedIn, validateRequest(chatSchemas.create), aiController.createChat);
router.get('/chats/:id', ...signedIn, withChatId, aiController.getChat);
router.patch('/chats/:id', ...signedIn, withChatId, validateRequest(chatSchemas.update), aiController.updateChat);
router.delete('/chats/:id', ...signedIn, withChatId, aiController.deleteChat);
router.post('/chats/:id/messages', ...signedIn, withChatId, validateRequest(chatSchemas.send), aiController.sendMessage);
router.post('/chats/:id/permission', ...signedIn, withChatId, validateRequest(chatSchemas.permission), aiController.answerPermission);
router.get('/chats/:id/assets/:assetId', ...signedIn, validateRequest(chatSchemas.assetId, 'params'), aiController.readAsset);
router.post('/chats/:id/saves/:saveId', ...signedIn, validateRequest(chatSchemas.saveId, 'params'), validateRequest(chatSchemas.saveAnswer), aiController.answerSave);
router.get('/chats/:id/saves/:saveId/files/:index', ...signedIn, validateRequest(chatSchemas.saveFile, 'params'), aiController.readSave);
router.get('/chats/:id/reply', ...signedIn, withChatId, aiController.rejoinReply);
router.get('/chats/:id/live', ...signedIn, withChatId, aiController.liveReply);
router.post('/chats/:id/stop', ...signedIn, withChatId, aiController.stopReply);
router.post('/chats/:id/attachments', ...signedIn, withChatId, aiController.receiveUpload, aiController.addAttachment);
router.delete('/chats/:id/attachments/:attachmentId', ...signedIn, validateRequest(chatSchemas.attachmentId, 'params'), aiController.removeAttachment);
router.get('/chats/:id/export', ...signedIn, withChatId, validateRequest(chatSchemas.exportQuery, 'query'), aiController.exportChat);

const withPromptId = validateRequest(promptSchemas.promptId, 'params');

router.get('/activity', ...signedIn, aiController.getActivity);
router.get('/usage', ...signedIn, aiController.getUsage);
router.get('/guide', ...signedIn, aiController.getGuide);
router.put('/guide', ...signedIn, validateRequest(guideSchemas.update), aiController.updateGuide);
router.post('/guide/seen', ...signedIn, validateRequest(guideSchemas.seen), aiController.markGuideSeen);
router.get('/prompts', ...signedIn, aiController.listPrompts);
router.post('/prompts', ...signedIn, validateRequest(promptSchemas.create), aiController.createPrompt);
router.patch('/prompts/:id', ...signedIn, withPromptId, validateRequest(promptSchemas.update), aiController.updatePrompt);
router.delete('/prompts/:id', ...signedIn, withPromptId, aiController.deletePrompt);

router.get('/files/browse', ...signedIn, validateRequest(chatSchemas.browse, 'query'), aiController.browseFiles);
router.get('/files/text', ...signedIn, validateRequest(chatSchemas.fileText, 'query'), aiController.readFileText);
router.get('/files/remote', ...signedIn, validateRequest(chatSchemas.remote, 'query'), aiController.loadRemote);
router.post('/files/save', ...signedIn, validateRequest(chatSchemas.fileSave), aiController.saveFile);
router.post('/files/save-address', ...signedIn, validateRequest(chatSchemas.fileSaveAddress), aiController.saveFileFromAddress);

router.get('/file-search', ...signedIn, aiController.getFileSearch);
const withArenaId = validateRequest(arenaSchemas.id, 'params');
router.get('/arena/projects', ...signedIn, aiController.listArenaProjects);
router.post('/arena/projects', ...signedIn, validateRequest(arenaSchemas.create), aiController.createArenaProject);
router.get('/arena/projects/:id', ...signedIn, withArenaId, aiController.getArenaProject);
router.patch('/arena/projects/:id', ...signedIn, withArenaId, validateRequest(arenaSchemas.update), aiController.updateArenaProject);
router.delete('/arena/projects/:id', ...signedIn, withArenaId, aiController.deleteArenaProject);
router.get('/arena/projects/:id/runs', ...signedIn, withArenaId, aiController.listArenaRuns);
router.post('/arena/projects/:id/runs', ...signedIn, withArenaId, validateRequest(arenaSchemas.start), aiController.startArenaRun);
router.get('/arena/runs/:id', ...signedIn, withArenaId, aiController.getArenaRun);
router.post('/arena/runs/:id/stop', ...signedIn, withArenaId, validateRequest(arenaSchemas.stop), aiController.stopArenaRun);
router.post('/arena/runs/:id/notes', ...signedIn, withArenaId, validateRequest(arenaSchemas.note), aiController.addArenaNote);
router.get('/arena/templates', ...signedIn, aiController.listArenaTemplates);
router.get('/arena/projects/:id/estimate', ...signedIn, withArenaId, aiController.estimateArenaRun);
router.get('/arena/runs/:id/files', ...signedIn, withArenaId, validateRequest(arenaSchemas.file, 'query'), aiController.getArenaFile);
router.post('/arena/runs/:id/files/save', ...signedIn, withArenaId, validateRequest(arenaSchemas.fileSave), aiController.saveArenaFile);
router.post('/arena/runs/:id/steps/:step/answer', ...signedIn, validateRequest(arenaSchemas.step, 'params'), validateRequest(arenaSchemas.answer), aiController.answerArenaStep);
router.post('/arena/runs/:id/steps/:step/replay', ...signedIn, validateRequest(arenaSchemas.step, 'params'), validateRequest(arenaSchemas.replay), aiController.replayArenaStep);
router.post('/arena/runs/:id/changes/:n/undo', ...signedIn, validateRequest(arenaSchemas.change, 'params'), aiController.undoArenaChange);
router.post('/file-search/estimate', ...signedIn, validateRequest(fileSearchSchemas.folders), aiController.estimateFileSearch);
router.put('/file-search', ...signedIn, validateRequest(fileSearchSchemas.folders), aiController.setFileSearch);
router.delete('/file-search', ...signedIn, aiController.removeFileSearch);
router.post('/file-search/check', ...signedIn, aiController.checkFileSearch);
router.get('/local-folders', ...signedIn, aiController.getLocalFolders);
router.delete('/local-folders/:device/:key', ...signedIn, aiController.ownerOnly('device'), aiController.removeLocalFolder);

const withToolServerId = validateRequest(toolSchemas.serverId, 'params');
router.get('/tools/callback', aiController.requireDatabase, validateRequest(toolSchemas.callback, 'query'), aiController.finishToolServerSignIn);
router.get('/tools/catalogue', ...signedIn, aiController.listToolCatalogue);
router.get('/tools/servers', ...signedIn, aiController.listToolServers);
router.post('/tools/servers', ...signedIn, validateRequest(toolSchemas.add), aiController.addToolServer);
router.patch('/tools/servers/:id', ...signedIn, withToolServerId, validateRequest(toolSchemas.update), aiController.updateToolServer);
router.delete('/tools/servers/:id', ...signedIn, withToolServerId, aiController.removeToolServer);
router.post('/tools/servers/:id/check', ...signedIn, withToolServerId, aiController.checkToolServerNow);
router.post('/tools/servers/:id/sign-in', ...signedIn, withToolServerId, aiController.startToolSignIn);

const withProviderId = validateRequest(providerSchemas.providerId, 'params');
router.get('/providers', ...signedIn, aiController.listProviders);
router.post('/providers', ...signedIn, validateRequest(providerSchemas.add), aiController.addProvider);
router.patch('/providers/:id', ...signedIn, withProviderId, validateRequest(providerSchemas.update), aiController.updateProvider);
router.delete('/providers/:id', ...signedIn, withProviderId, aiController.removeProvider);
router.post('/providers/:id/check', ...signedIn, withProviderId, aiController.checkProviderNow);
router.put('/providers/:id/cloud', ...signedIn, withProviderId, validateRequest(providerSchemas.cloud), aiController.switchCloud);

// Training a model on one of a person's own computers, run there by the desktop app.
const withTrainingId = validateRequest(trainingSchemas.trainingId, 'params');
router.get('/trainings', ...signedIn, ownedNamed, aiController.listTrainings);
router.get('/trainings/models', ...signedIn, ownedNamed, validateRequest(trainingSchemas.models, 'query'), aiController.listTrainable);
router.get('/trainings/hub-key', ...signedIn, ownedNamed, aiController.getHubKey);
router.put('/trainings/hub-key', ...signedIn, ownedNamed, validateRequest(trainingSchemas.hubKey), aiController.saveHubKey);
router.delete('/trainings/hub-key', ...signedIn, ownedNamed, aiController.removeHubKey);
router.get('/trainings/base', ...signedIn, ownedNamed, validateRequest(trainingSchemas.base, 'query'), aiController.checkTrainingBase);
router.post('/trainings/plan', ...signedIn, ownedNamed, validateRequest(trainingSchemas.plan), aiController.planTraining);
router.post('/trainings/merge', ...signedIn, ownedNamed, validateRequest(trainingSchemas.merge), aiController.mergeTrainings);
router.post('/trainings', ...signedIn, ownedNamed, validateRequest(trainingSchemas.start), aiController.startTraining);
router.post('/trainings/:id/stop', ...signedIn, ownedNamed, withTrainingId, aiController.stopTraining);
router.delete('/trainings/:id', ...signedIn, ownedNamed, withTrainingId, aiController.removeTraining);

const withLabId = validateRequest(labSchemas.id, 'params');
const withLabLesson = validateRequest(labSchemas.lesson, 'params');
router.get('/lab', ...signedIn, ownedNamed, aiController.listLabs);
router.post('/lab', ...signedIn, ownedNamed, validateRequest(labSchemas.create), aiController.createLab);
router.post('/lab/book', ...signedIn, ownedNamed, aiController.receiveUpload, aiController.readLabBook);
router.get('/lab/helper-terms', ...signedIn, ownedNamed, validateRequest(labSchemas.helper, 'query'), aiController.checkHelperTerms);
router.get('/lab/:id', ...signedIn, ownedNamed, withLabId, aiController.getLab);
router.put('/lab/:id', ...signedIn, ownedNamed, withLabId, validateRequest(labSchemas.update), aiController.updateLab);
router.delete('/lab/:id', ...signedIn, ownedNamed, withLabId, aiController.deleteLab);
router.post('/lab/:id/write', ...signedIn, ownedNamed, withLabId, validateRequest(labSchemas.write), aiController.writeLabLessons);
router.post('/lab/:id/write/stop', ...signedIn, ownedNamed, withLabId, aiController.stopLabWriting);
router.put('/lab/:id/lessons/:lesson', ...signedIn, ownedNamed, withLabLesson, validateRequest(labSchemas.editLesson), aiController.editLabLesson);
router.delete('/lab/:id/lessons/:lesson', ...signedIn, ownedNamed, withLabLesson, aiController.removeLabLesson);
router.post('/lab/:id/train', ...signedIn, ownedNamed, withLabId, aiController.trainLab);
router.post('/lab/:id/exam', ...signedIn, ownedNamed, withLabId, aiController.examineLab);
router.post('/lab/:id/exam/pick', ...signedIn, ownedNamed, withLabId, validateRequest(labSchemas.pick), aiController.pickLabBlind);
router.post('/lab/:id/result', ...signedIn, ownedNamed, withLabId, validateRequest(labSchemas.result), aiController.decideLab);

router.get('/rentals', ...signedIn, aiController.listRentals);
router.get('/rentals/cards', ...signedIn, aiController.listRentalCards);
router.get('/rentals/compare', ...signedIn, authMiddleware.checkPermission(RIGHTS.MANAGE_ALL_USERS), validateRequest(rentalSchemas.compare, 'query'), aiController.getRentalComparison);
router.post('/rentals', ...signedIn, validateRequest(rentalSchemas.start), aiController.startRental);
router.post('/rentals/:id/end', ...signedIn, validateRequest(rentalSchemas.rentalId, 'params'), aiController.endRental);
router.post('/rentals/:id/extend', ...signedIn, validateRequest(rentalSchemas.rentalId, 'params'), validateRequest(rentalSchemas.extend), aiController.extendRental);

export default router;
