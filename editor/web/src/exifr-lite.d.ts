// The lite build (JPEG + HEIC, EXIF only) has the same API as the full one.
declare module 'exifr/dist/lite.esm.mjs' {
  import exifr from 'exifr'
  export default exifr
}
