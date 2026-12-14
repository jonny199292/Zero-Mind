# aihub-worker

Lasă un prieten să folosească placa video, Blender sau ComfyUI de pe PC-ul tău, prin [Tailscale](https://tailscale.com), numai după ce îi accepți cererea.

## Windows
Nu se instalează nimic.
1. Descarcă `aihub-worker-<versiune>.zip` din pagina **Releases** a acestui repo (release-ul `worker`) și dezarhivează-l.
2. Dublu-click pe `Porneste.cmd`. Dacă Windows întreabă, alege **Run**.
3. Se deschide o pagină în browser. Acolo accepți sau refuzi cereri (compari codul de 6 cifre), scoți un prieten, alegi ce oferi, vezi cât are liber PC-ul (procesor, memorie, disc, rețea, plăci) și jurnalul. Poți bifa să pornească odată cu Windows.
4. Îți trebuie Tailscale: pagina are linkul; intri în cont, sau lipești cheia de invitație primită.
5. Lasă fereastra neagră deschisă. Dacă o închizi, worker-ul se oprește.

În arhivă sunt doar `node.exe` oficial de la Node.js, sursele din acest repo și fișierul `.cmd`. Ca să îl scoți, dublu-click pe `Sterge-tot.cmd` și scrii DA. Dacă antivirusul îl blochează, nu adăuga excepții fără să vorbești cu cel care ți l-a trimis.

**Trimite și tu de lucru:** pe pagină, **Caută PC-uri** și **Adaugă** (celălalt te acceptă), apoi alegi un fișier `.blend` și cadrele. Rezultatele vin în `rezultate`. Ca lucrarea să meargă mai departe și cu PC-ul tău închis, celelalte PC-uri trebuie să se fi adăugat și între ele. **Urgență** oprește pentru o oră ce rulează pe un PC și te pune în față: numai când chiar nu se poate aștepta.

**Un cadru pe mai multe PC-uri:** alege „pe eșantioane” sau „pe fâșii”; vezi în pagină cum se curăță imaginea. Din cadrele unei animații, butonul **Video** face un MP4. Randările folosesc acum placa video.

**Sesiune de 1h / 3h:** unul pornește sesiunea, ceilalți apasă **Intru** pe pagina lor și aleg ce dau. La final nu mai primesc nimic.

**Atenție la placa video:** cât e bifată, o poate folosi orice dispozitiv pe care regulile Tailscale îl lasă să ajungă la tine, nu doar cei acceptați.

**Actualizări:** se ia numai o versiune mai nouă, semnată cu cheia din arhivă. Implicit întreabă. Dacă versiunea nouă nu pornește, se întoarce la cea veche.

## Linux
Cu Node.js 22.13 sau mai nou (nu e nimic de instalat cu npm):
```
node bin/aihub-worker.js init
node bin/aihub-worker.js start
node bin/aihub-worker.js requests
node bin/aihub-worker.js accept <id>
```
`node bin/aihub-worker.js --help` arată restul.

## Arhiva
`node installer/build.js` o construiește din aceste surse.
