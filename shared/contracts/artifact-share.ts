/** Returned only through the authenticated sharing endpoint. Never included in model context. */
export type ArtifactShare = {
  url: string;
  createdAt: number;
  publishedAt: number;
  publishedArtifactId: string;
  publishedVersion: number;
};
export type ArtifactShareState = { share: ArtifactShare | null };
