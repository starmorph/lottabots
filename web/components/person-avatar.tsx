import './person-avatar.css';
import { useState } from 'react';
import type { MultiplayerPerson } from '../../shared/contracts/multiplayer.ts';
import { personPhotoUrl } from '../../shared/contracts/person-photo.ts';

export function PersonAvatar({ person }: { person: MultiplayerPerson }) {
  const url = personPhotoUrl(person.photoUrl, person.id);
  const [failed, setFailed] = useState<string>();
  const [loaded, setLoaded] = useState<string>();
  const initials = person.label
    .trim()
    .split(/\s+/u)
    .slice(0, 2)
    .map((word) => Array.from(word)[0] ?? '')
    .join('')
    .toLocaleUpperCase();
  return (
    <span className="people-initial" aria-hidden="true">
      {initials}
      {url && failed !== url && (
        <img
          key={url}
          src={url}
          alt=""
          referrerPolicy="no-referrer"
          loading="lazy"
          decoding="async"
          className={loaded === url ? 'people-photo loaded' : 'people-photo'}
          onLoad={() => setLoaded(url)}
          onError={() => setFailed(url)}
        />
      )}
    </span>
  );
}
