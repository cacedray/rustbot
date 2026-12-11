/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Camera page: where models and textures load from. Unset = Facepunch's CDN. */
  readonly VITE_CAMERA_ASSET_BASE?: string;
}
