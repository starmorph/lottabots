import { readBytes } from '../http/response-body.ts';
import sharp from 'sharp';
import { isRecord } from '../../shared/contracts/validation.ts';

/** Log why a photo fell back to initials. Reasons are fixed strings; no user or URL data. */
function unavailable(reason: string): null {
  console.warn(`Slack photo unavailable: ${reason}`);
  return null;
}

/** Accept only custom images hosted on Slack's avatar CDN. No bearer is sent to the CDN. */
export async function slackProfileImage(
  value: unknown,
  userId: string,
  teamId: string,
  fetchImpl = fetch,
): Promise<Buffer | null> {
  if (!isRecord(value) || value.id !== userId) return unavailable('user_mismatch');
  if (value.team_id !== teamId) return unavailable('team_mismatch');
  if (value.deleted !== false || value.is_bot === true || value.is_app_user === true)
    return unavailable('not_a_person');
  const profile = value.profile;
  if (!isRecord(profile) || profile.is_custom_image !== true) return unavailable('no_custom_image');
  const candidate = [profile.image_192, profile.image_72, profile.image_512].find(
    (url): url is string => typeof url === 'string' && url.length > 0 && url.length <= 2048,
  );
  if (!candidate) return unavailable('no_image_url');
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return unavailable('invalid_image_url');
  }
  if (
    url.protocol !== 'https:' ||
    url.hostname !== 'avatars.slack-edge.com' ||
    url.port ||
    url.username ||
    url.password ||
    url.hash
  )
    return unavailable('untrusted_host');
  const response = await fetchImpl(url, {
    redirect: 'error',
    credentials: 'omit',
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok || response.redirected) {
    await response.body?.cancel();
    return unavailable(response.redirected ? 'cdn_redirect' : `cdn_http_${response.status}`);
  }
  const bytes = await readBytes(response, 1_000_000);
  if (
    !(bytes[0] === 0xff && bytes[1] === 0xd8) &&
    !bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) &&
    !['GIF87a', 'GIF89a'].includes(bytes.subarray(0, 6).toString()) &&
    !(bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP')
  )
    return unavailable('not_raster');
  // Re-encode bounded raster input, stripping metadata and rejecting HTML/SVG responses.
  const image = sharp(bytes, { limitInputPixels: 4_000_000, animated: false });
  const metadata = await image.metadata();
  if (!['jpeg', 'png', 'webp', 'gif'].includes(metadata.format ?? ''))
    return unavailable('unsupported_format');
  return image.rotate().resize(192, 192, { fit: 'cover' }).jpeg({ quality: 85 }).toBuffer();
}
