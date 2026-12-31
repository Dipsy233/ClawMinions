#!/usr/bin/env node
import { buildFrontend } from '../../../scripts/build/build-frontend.mjs';

buildFrontend('desktop', { force: process.argv.includes('--force') });
