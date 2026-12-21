import { app } from '@azure/functions';
import * as df from 'durable-functions';
import { registerHealthFunction } from './functions/health.js';
import { registerWorkOrderIngressFunction } from './functions/workOrderIngress.js';
import { registerSmokeWorkflow } from './orchestrators/smoke.js';
import { registerWorkOrderLifecycleWorkflow } from './orchestrators/workOrderLifecycle.js';

registerHealthFunction(app);
registerSmokeWorkflow(df, app);
registerWorkOrderLifecycleWorkflow(df);
registerWorkOrderIngressFunction(df, app);
