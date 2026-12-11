import { NAVER_DEFAULTS, type MailConfig } from './mail/imap';

type ConfigEnv = Partial<Record<'IMAP_HOST' | 'IMAP_PORT' | 'SMTP_HOST' | 'SMTP_PORT' | 'SAVE_SENT_COPY', string>>;

export function mailConfig(env: ConfigEnv): MailConfig {
  const imapHost = env.IMAP_HOST || NAVER_DEFAULTS.imapHost;
  return {
    imapHost,
    imapPort: Number(env.IMAP_PORT) || NAVER_DEFAULTS.imapPort,
    smtpHost: env.SMTP_HOST || NAVER_DEFAULTS.smtpHost,
    smtpPort: Number(env.SMTP_PORT) || NAVER_DEFAULTS.smtpPort,
    saveSentCopy: env.SAVE_SENT_COPY !== 'false',
    // 네이버 IMAP은 HEADER 검색이 늘 0건이라 시간만 쓴다. 대화 찾기는 헤더를 직접 읽는 쪽으로 바로 간다
    ...(imapHost === NAVER_DEFAULTS.imapHost ? { headerSearch: false } : {}),
  };
}

/**
 * 로그인(OAuth 권한) 유지 기간, 초 단위. 쓸 때마다(토큰 갱신마다) 이만큼 뒤로 밀린다.
 * 1년: 가끔 쓰는 사람도 다시 로그인하지 않게 하되, 버려진 연결의 암호화된 비밀번호 사본은 1년 뒤 지워지게.
 */
export const REFRESH_TOKEN_TTL = 365 * 24 * 60 * 60;

/**
 * 동적 등록(/oauth/register) 클라이언트의 수명. 라이브러리는 수명이 절반 이하로 남았을 때만 연장하므로,
 * 한 번도 연장되지 않은 클라이언트도 로그인 유지 기간(1년)보다 먼저 사라지지 않게 그 두 배로 둔다.
 */
export const CLIENT_REGISTRATION_TTL = 2 * REFRESH_TOKEN_TTL;

/** ALLOWED_USERS가 비어 있으면 모두 허용 */
export function isAllowedUser(allowed: string | undefined, login: string): boolean {
  const list = (allowed ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase().replace(/@naver\.com$/, ''))
    .filter(Boolean);
  return list.length === 0 || list.includes(login.toLowerCase().replace(/@naver\.com$/, ''));
}
