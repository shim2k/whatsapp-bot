module.exports = {
  apps: [
    {
      name: "whatsapp-bot",
      script: "dist/index.js",
      cwd: "/home/ec2-user/whatsapp-bot",
      node_args: "--enable-source-maps",
      env: {
        NODE_ENV: "production",
      },
      // Restart policy
      max_restarts: 10,
      min_uptime: "10s",
      restart_delay: 3000,
      // Logs
      out_file: "/home/ec2-user/whatsapp-bot/logs/pm2-out.log",
      error_file: "/home/ec2-user/whatsapp-bot/logs/pm2-err.log",
      merge_logs: true,
      log_date_format: "YYYY-MM-DD HH:mm:ss",
    },
  ],
};
