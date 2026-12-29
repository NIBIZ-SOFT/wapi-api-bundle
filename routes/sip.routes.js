import express from 'express';
import sipConfigController from '../controllers/sip-config.controller.js';
import { authenticate } from '../middlewares/auth.js';
import { checkPermission } from '../middlewares/permission.js';
import { requireSubscription } from '../middlewares/plan-permission.js';

const router = express.Router();

router.use(authenticate);
router.use(requireSubscription);

router.get('/status', checkPermission('view.whatsapp_calling'), sipConfigController.getSipStatus);
router.get('/active-extension', checkPermission('view.whatsapp_calling'), sipConfigController.getActiveSipExtension);
router.post('/web-call', checkPermission('create.whatsapp_calling'), sipConfigController.startWebSipCall);
router.post('/hangup', checkPermission('update.whatsapp_calling'), sipConfigController.hangupSipCall);
router.get('/config', checkPermission('view.whatsapp_calling'), sipConfigController.getSipConfig);
router.put('/config', checkPermission('update.whatsapp_calling'), sipConfigController.updateSipConfig);
router.post('/sync', checkPermission('update.whatsapp_calling'), sipConfigController.syncSipTrunk);
router.post('/outbound', checkPermission('create.whatsapp_calling'), sipConfigController.initiateSipOutboundCall);
router.post('/transfer', checkPermission('update.whatsapp_calling'), sipConfigController.transferActiveSipCall);

export default router;
