/**
 * PM2 process definition for the always-running Stream Clipper Bot worker.
 *
 * The long-lived process is the chat MONITOR (it connects to authorized
 * channels and records spikes 24/7). The offline batch (download → render →
 * publish) is run on demand or on a schedule via `npm run process` / a cron
 * job — it is intentionally NOT a PM2 app, since it is short-lived.
 *
 * Usage on the Oracle VM (from the repo root, after `npm run build`):
 *   pm2 start ecosystem.config.cjs --env production
 *   pm2 logs stream-clipper-bot
 *   pm2 restart stream-clipper-bot
 *   pm2 save && pm2 startup     # survive reboots
 */

module.exports = {
  apps: [
    {
      name: 'stream-clipper-bot',
      // Run the compiled entry directly; `monitor` is the always-on command.
      script: 'dist/index.js',
      args: 'monitor',
      cwd: __dirname,
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      max_restarts: 10,
      restart_delay: 5000,
      // Never enable file watching in production — it would restart the bot
      // whenever it writes clips/logs.
      watch: false,
      max_memory_restart: '600M',
      env: {
        NODE_ENV: 'development',
      },
      env_production: {
        NODE_ENV: 'production',
      },
      error_file: './logs/stream-clipper-bot.error.log',
      out_file: './logs/stream-clipper-bot.out.log',
      merge_logs: true,
      time: true,
    },
  ],
};
