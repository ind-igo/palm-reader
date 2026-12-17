# The experiment

## What is this?

An experiment in what's called **Fuzzy Extraction**, which lets your produce a cryptographic key from something you can't measure the same way twice. Think fingerprints or your iris, or in this case, the creases of your palms and the back of your knucks. Palm reader is an experiment to use your hands, because no equipment is necessary except a camera.

## Why?

I've long wanted to experiment with different ways of securing secrets in a self-sovereign way. Seed phrases work but are hard to manage and prone to mishandling. What if we could use our body so we don't need to remember anything?

# FAQ

## Your key’s *fingerprint.*

Each test key draws its own pattern. Recover the same key and you’ll see the same curves and colors. Choose **Begin scan** to create a new key, even with the same hands.

> Use test data only and keep your .palm file private.

### How it works

Two scans, *one key.*

A slight tilt or a change in light can make the same hand look different to a camera. Error correction lets Palm Reader recover the exact key even when some readings change.

**Scan your hands**

Show your palms and knuckles to the camera. By default, your browser reads the creases from two angles.

**Create a .palm file**

Your browser uses those readings to encrypt a random 256-bit test key. The file holds the encrypted key and error-correction data.

**Test recovery**

Scan again in the same tab. If recovery works, you can see which readings changed and check that all 256 bits of the key match.

### What's the difference between this and FaceID or a fingerprint reader?

FaceID and fingerprint readers generally do not derive entropy from your body. Instead, they learn to recognize your body parts and unlock a secret key within their hardware. Palm reader instead tries to derive enough entropy purely from you with no specialized hardware, just a camera.

### Can I use this for securing my keys?

No, unfortunately not. This was an experiment to see if we could achieve enough bits of security from just our hands. Our goal was to get to 256 bits of entropy, to match what a seed phrase, but in our experiments we only achieved 70-76 bits. However, this can be theoretically be improved. Ask your agent!

### Do I need to save the .palm file?

Only if you want to recover the key after closing this tab. Choose **Test recovery** to try now, or save the file and choose **Open .palm** next time.

### Why didn’t my second scan work?

Even the same hands can give different readings. Try again in even light, at the same distance from the camera, with your fingers relaxed. If you set a passphrase, check it too.

### Does the file contain photos of my hands?

No. It stores the encrypted test key, any encrypted message and data that helps correct differences between scans. That data reveals some information about your hand readings. Anyone with the file can test guesses offline.

### Where does my data go?

Your browser downloads the hand tracker and model from jsDelivr and Google. It processes scans, keys and files locally. The camera stops after capture or cancellation.

This tab keeps the last test key, file and first readings in memory so you can compare scans. Choose Clear session or reload to discard this data. Downloads and clipboard copies remain.
