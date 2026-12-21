import { app } from '@azure/functions';
import * as df from 'durable-functions';
import { registerHealthFunction } from './functions/health.js';
import { registerSmokeWorkflow } from './orchestrators/smoke.js';

registerHealthFunction(app);
registerSmokeWorkflow(df, app);
