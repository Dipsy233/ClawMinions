import type { CapacitorConfig } from '@capacitor/cli';
const config: CapacitorConfig = {
  appId: 'io.clawminions.mobile', appName: 'ClawMinions', webDir: 'dist',
  server: { hostname: 'localhost', androidScheme: 'http', cleartext: true },
  android: { allowMixedContent: false, webContentsDebuggingEnabled: false },
};
export default config;
