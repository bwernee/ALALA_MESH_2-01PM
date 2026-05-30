# ALALA Mobile App — Technical Limitations & Requirements

**Purpose:** Reference for project defense / skill test discussion with professor  
**App:** ALALA — memory care / flashcard / brain games mobile application  
**Stack:** Ionic + Angular + Capacitor 7 (hybrid Android app) + Firebase + Cloudinary

---

## Quick Summary

| Topic | ALALA Answer |
|-------|--------------|
| **Minimum Android** | 6.0 Marshmallow (API 23) |
| **Recommended Android** | 10+ (API 29+) for smooth use |
| **Recommended RAM** | 3 GB or more |
| **Platform** | Android (Capacitor); no iOS build in repo |
| **Internet** | Required for most features |
| **Permissions** | Internet, Camera, Microphone, Storage/Media |
| **Image limit** | 5 MB (compressed ~1 MB for Firebase) |
| **Audio limit** | 60 seconds max |
| **Video limit** | 60 sec, 60 MB, 720p max |
| **Offline support** | Limited local cache only |
| **Low-end issues** | Lag, timeouts, storage quota, permission problems |

---

## 1. What Is ALALA? (Technical Context)

ALALA is a **hybrid mobile app**:

- **Ionic + Angular** — user interface
- **Capacitor 7** — wraps the web app as a native Android app (runs inside Android WebView)
- **Firebase** — login, database (Firestore), some file storage
- **Cloudinary** — video hosting and streaming

The repository currently has an **Android** build only — there is **no iOS folder**, so deployment is **Android-focused**.

---

## 2. What Android Versions Are Supported?

From `android/variables.gradle`:

| Setting | Value | Meaning |
|--------|--------|---------|
| **Minimum (minSdk)** | **API 23** | Android **6.0 (Marshmallow)** and newer |
| **Target (targetSdk)** | **API 35** | Built for **Android 15** behavior |
| **Compile SDK** | **API 35** | Uses latest Android SDK to build |

**How to explain:**

> "Our app officially supports **Android 6.0 and above**. We target modern Android (15), but we still allow older phones back to 2015-era devices."

**Note:** Very old phones may run slowly or have compatibility issues.

---

## 3. What Minimum Phone Specifications Are Needed?

The project does **not define explicit RAM/CPU requirements** in code. Practical guidance:

### Official minimum (from code)

- **Android 6.0+**
- **Internet** for most features
- **Camera + microphone** for full media features (optional if user only uploads existing files)

### Recommended for smooth use

| Spec | Recommendation |
|------|----------------|
| **Android version** | **Android 10+ (API 29+)** |
| **RAM** | **3 GB or more** |
| **Storage** | **32 GB+** (app + photos/videos/cache) |
| **Network** | Stable **Wi‑Fi or 4G/5G** for uploads and sync |
| **WebView** | Updated **Android System WebView** |

**Why:** ALALA loads images, plays audio, streams videos, runs memory games, and syncs with Firebase — all need memory and a decent processor.

---

## 4. What Android/API Level Is Recommended for Smooth Usage?

| Tier | Android Version | API | Experience |
|------|-----------------|-----|------------|
| **Minimum supported** | 6.0 Marshmallow | 23 | May work, but slower and more bugs |
| **Recommended** | 10–12 | 29–31 | Good balance of performance + permissions |
| **Best** | 13+ | 33+ | Better media permission handling, smoother WebView |

**Talking point:**

> "We support Android 6+, but we recommend **Android 10 or newer** for reliable camera, audio, storage, and performance."

---

## 5. What Permissions Are Required?

From `AndroidManifest.xml`:

| Permission | Why ALALA needs it |
|-----------|-------------------|
| **INTERNET** | Login, Firebase sync, Cloudinary video upload/stream |
| **CAMERA** | Take photos for flashcards, profile, memory games |
| **RECORD_AUDIO** | Record voice clips on flashcards (max 60 seconds) |
| **READ/WRITE_EXTERNAL_STORAGE** | Access files on older Android |
| **READ_MEDIA_VIDEO** | Pick/upload videos on newer Android |

**User-facing behavior:**

- If user **denies camera or mic**, those features fail with messages like "Allow camera access in Settings."
- Devices **without** a camera can still install the app, but camera features won't work.

**Potential compatibility gap:**

- On **Android 13+**, apps often need **`READ_MEDIA_IMAGES`** for gallery photo access.
- Manifest has `READ_MEDIA_VIDEO` but **not** `READ_MEDIA_IMAGES`.
- Photo picking may still work via Camera plugin intents, but this is a **potential limitation** on some newer devices.

---

## 6. Is Internet Required for Some Features?

**Yes — internet is central to ALALA.**

### Requires internet

| Feature | Why |
|---------|-----|
| **Login / signup** | Firebase Authentication |
| **Saving flashcards, patient profiles, settings** | Firestore database |
| **Syncing progress & statistics** | Firestore |
| **Video memories** | Upload/download via Cloudinary |
| **Caregiver / family sharing** | Firebase backend |
| **Most uploads and edits** | Cloud sync |

### Partial offline / limited offline

The app uses **localStorage caching** for some data:

- Games like **Name That Memory** and **Category Match** cache cards locally
- People/Places/Objects pages cache lightweight flashcard data

**Limitations of offline mode:**

- Not a full offline-first architecture
- Cached data can be **outdated**
- **Videos, new logins, and cloud saves need internet**
- Uploads can **timeout** on slow networks

**Simple explanation:**

> "ALALA is mostly **online-first**. Some games can use cached cards offline, but login, syncing, and media uploads generally need internet."

---

## 7. Storage / Camera / Audio Requirements

### Camera

- Used for: flashcard photos, profile photos, video recording, memory recall photos
- Image quality: **85%** when capturing
- On native Android, photos can be **saved to gallery**

### Microphone / audio

- Voice recording on flashcards: **maximum 60 seconds**
- Uses Capacitor Voice Recorder on Android
- Large audio stored on device filesystem (Firestore has ~1 MB field limits)

### Storage (on phone)

- **localStorage** used for caching — typical WebView limit ~**5–10 MB**
- Code handles **"quota exceeded"** by deleting heavy caches
- Large images/audio **not fully stored in localStorage**
- Audio files use **Capacitor Filesystem** on device storage

---

## 8. Upload Limits for Videos / Audio / Images

### Images (flashcards, general)

- **Max 5 MB** per image
- Compressed to about **1.03 MB** before saving to Firebase/Firestore

### Profile photos

- **Max 5 MB**
- **PNG or JPEG only**

### Audio (flashcard voice clips)

- **Max 60 seconds** recording time
- Stored as files when too large for inline Firebase storage

### Videos (Video Memories)

| Limit | Value |
|-------|-------|
| **Max duration** | **60 seconds** |
| **Max file size** | **60 MB** |
| **Max resolution** | **720p** (long edge ≤ 1280px, short edge ≤ 720px) |
| **Upload timeout** | **10 minutes** (Cloudinary) |

### Memory Recall games

| Feature | Limit |
|---------|-------|
| **Personal recall library** | Max **6 photos** |
| **Add photo flow** | Max **9 photos**, minimum **6** needed to play |

### Firebase technical limit

- Firestore documents have practical **~1 MB field limit**
- Images compressed; audio/video use file storage / Cloudinary instead

### Local cache limit

- Cached flashcard images in localStorage: max **~900 KB** per image
- Audio is **not** stored in localStorage (too large)

---

## 9. What Devices Might Experience Lag or Performance Issues?

| Device type | Likely issues |
|-------------|---------------|
| **Android 6–8, 1–2 GB RAM** | Slow UI, lag in games, slow image compression |
| **Android Go / budget phones** | WebView slowness, video buffering, upload failures |
| **Old WebView versions** | Camera/gallery bugs, audio decode issues |
| **Low storage phones** | Cache cleanup, failed saves, upload errors |
| **Slow 2G/3G networks** | Firebase/Cloudinary timeouts, videos not loading |
| **Many cached flashcards** | localStorage quota pressure |

**Heavy features:**

- **Video Memories** (streaming + scrolling UI)
- **Statistics charts** (Chart.js)
- **Image compression in WebView**
- **Multiple audio players** on flashcard pages

---

## 10. What Issues Could Happen on Low-End Devices?

1. **localStorage full** → app clears old caches; some data may not save locally
2. **Large camera photos** → compression needed; may feel slow
3. **Audio/video decode failures** → playback may not work on all codecs
4. **Network timeouts** → "Check your connection and try again"
5. **Permission denied** → camera/mic features blocked
6. **Firebase write too large** → image must be compressed below ~1 MB
7. **WebView memory limits** → app may feel sluggish after long use

---

## 11. What Devices May NOT Fully Support App Features?

| Scenario | Impact |
|----------|--------|
| **No camera** | Cannot record video/take photos; may still upload files |
| **No microphone** | Cannot record flashcard audio |
| **No Google Play Services** | Firebase may be unreliable |
| **Tablets without rear camera** | Camera capture limited |
| **Very old Android (6–7)** | Storage permissions behave differently |
| **iOS** | **Not in current repo** — would need separate build |
| **Desktop web only** | Some native media flows differ; Android APK is main target |

**Note:** `@capacitor-community/speech-recognition` is in dependencies but **not used in source code** — voice-to-text is **not a current feature**.

---

## 12. User Role Restrictions (App Logic)

| Role | Restrictions |
|------|-------------|
| **Caregiver** | Full patient management |
| **Family member** | Cannot create patients |
| **Patient mode** | Simplified UI; some edit/admin features hidden |

---

## 13. Hardware / Software Restrictions Before Deployment

### Platform

- [ ] **Android APK/AAB** is the current mobile target
- [ ] **No iOS build** in repository yet
- [ ] App ID still default: `io.ionic.starter` (should be changed for production)

### Backend dependencies

- [ ] **Firebase project** must be active (Auth + Firestore + Storage)
- [ ] **Cloudinary account** required for video memories
- [ ] **Internet required** for core functionality

### Security / production concerns

- Firebase and Cloudinary keys are in `environment.ts`
- Firebase public keys are normal in client apps
- **Cloudinary API secret in client code is a security risk** for production
- Users must **grant permissions** at runtime for full functionality

### Testing recommendations before deployment

- Test on **3 device tiers**: budget (2GB RAM), mid-range, modern Android 13+
- Test on **Wi‑Fi and mobile data**
- Test **deny permissions** scenarios (camera, mic, storage)
- Test **low storage** and **slow network**
- Test **60-second video** and **60-second audio** limits

---

## 14. Sample Answers for Professor (Short Scripts)

**Q: What are the main limitations?**

> "ALALA is an online-first Android app. It needs internet for login and syncing, camera and microphone for full media features, and it has strict upload limits — 5 MB images, 60-second audio, 60-second 720p videos. It works on Android 6+, but runs best on Android 10+ with at least 3 GB RAM."

**Q: Can it work offline?**

> "Partially. Some flashcards and games use local cache, but most features — especially login, cloud save, and videos — require internet."

**Q: Why these upload limits?**

> "Firebase Firestore has about a 1 MB document limit, so we compress images. Videos go to Cloudinary with a 60 MB / 60 second / 720p cap to keep uploads reliable on mobile networks."

**Q: What phones might struggle?**

> "Old Android phones with low RAM, outdated WebView, or slow internet — especially for video playback, image compression, and cloud uploads."

**Q: Why hybrid (Ionic/Capacitor) instead of fully native?**

> "We use one codebase (HTML/CSS/TypeScript) for faster development and easier maintenance. Capacitor gives native access to camera, microphone, and filesystem while keeping a single web-based UI."

**Q: What happens if permissions are denied?**

> "Features that need that hardware stop working — e.g., no mic means no voice flashcards. The app shows user-friendly errors and suggests checking Settings."

---

## 15. Key Source References (In Codebase)

| Topic | File / Location |
|-------|-----------------|
| Android min/target SDK | `android/variables.gradle` |
| Permissions | `android/app/src/main/AndroidManifest.xml` |
| Image/audio limits | `src/app/add-flashcard/add-flashcard.page.ts` |
| Profile image limits | `src/app/utils/profile-image-validation.util.ts` |
| Video limits | `src/app/pages/video-memories/video-memories.page.ts` |
| Memory recall photo limits | `src/app/pages/memory-recall-personal/`, `memory-recall-add-photo/` |
| Local storage quota handling | `src/app/utils/safe-local-storage.util.ts` |
| Flashcard cache limits | `src/app/utils/flashcard-local-cache.util.ts` |
| Cloudinary upload timeout | `src/app/services/cloudinary.service.ts` |
| Firebase timeout handling | `src/app/services/firebase.service.ts` |

---

*Document prepared for ALALA project defense / skill test — based on codebase analysis.*
