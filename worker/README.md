# aihub-worker

Lasă un prieten să folosească placa video, Blender sau ComfyUI de pe PC-ul tău, prin [Tailscale](https://tailscale.com), numai după ce îi accepți cererea.

## Windows
1. Descarcă `AihubWorker.exe` din pagina **Releases** a acestui repo (release-ul `worker`).
2. Pornește-l. Fișierul nu e semnat cu certificat plătit, deci Windows poate spune „Windows protected your PC”: **More info → Run anyway**. Dacă antivirusul îl blochează, nu adăuga excepții fără să vorbești cu cel care ți l-a trimis.
3. **Instalează.** Merge în `%LOCALAPPDATA%\aihub-worker`, fără drepturi de administrator, și descarcă Node.js de pe nodejs.org (verificat cu sha256).
4. Tailscale: dacă lipsește, fereastra are un buton care îl instalează. Intri în cont, sau lipești cheia de invitație primită.
5. La prima pornire, firewall-ul poate întreba despre Node.js: permite. Ascultă numai pe adresa Tailscale.

Punctul de lângă ceas: verde pornit, portocaliu în pauză, gri oprit. În fereastră accepți sau refuzi cereri (compari codul de 6 cifre), scoți un prieten, alegi ce oferi, vezi jurnalul și dezinstalezi.

**Atenție la placa video:** cât e bifată, o poate folosi orice dispozitiv pe care regulile Tailscale îl lasă să ajungă la tine, nu doar cei acceptați.

**Actualizări:** programul instalează numai o versiune mai nouă, semnată cu cheia pusă în el. Implicit întreabă. Dacă versiunea nouă nu pornește, se întoarce la cea veche.

## Linux
Cu Node.js 22.13 sau mai nou (nu e nimic de instalat cu npm):
```
node bin/aihub-worker.js init
node bin/aihub-worker.js start
node bin/aihub-worker.js requests
node bin/aihub-worker.js accept <id>
```
`node bin/aihub-worker.js --help` arată restul.

## Compilare
Cu .NET SDK și Node.js: `node installer/build.js`.
