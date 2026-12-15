export interface Env {
  DATABASE_URL: string;
  RESEND_API_KEY: string;
  RESEND_WEBHOOK_SECRET?: string;
  EMAIL_FROM: string;
  EMAIL_FROM_TRANSACTIONAL?: string;
  EMAIL_FROM_OUTREACH?: string;
  EMAIL_FROM_HIRING?: string;
  EMAIL_POSTAL_ADDRESS?: string;
  HR_EMAIL: string;
  SUPPORT_EMAIL?: string;
  JWT_SECRET: string;
  ADMIN_EMAIL: string;
  ADMIN_USERNAME?: string;
  ADMIN_PASSWORD: string;
  FRONTEND_URL: string;
  TURNSTILE_SECRET_KEY?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  NODE_ENV?: string;
  MEETING_DOWNLOAD_EVENT_SECRET?: string;
  R2_BUCKET: R2Bucket;
}
