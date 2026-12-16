# MyPhone

Voir le téléphone de FiveM dans un navigateur et l'utiliser comme dans le jeu,
pour soi seul.

## Principe

Le téléphone est une page web affichée par FiveM par-dessus le jeu (la « NUI »).
FiveM fournit sur ton PC un débogueur local (port `13172`) qui sait :

- envoyer l'image de cette interface ;
- recevoir des clics, du défilement et des touches.

MyPhone s'en sert comme d'un **bureau à distance** : il affiche l'image et renvoie tes
clics. Il n'exécute aucun code dans la page du téléphone et ne la modifie pas.

```
Ton navigateur (PC, ou téléphone via un VPN privé)
   ⇅  page protégée par mot de passe
MyPhone sur ton PC
   ⇅  débogueur FiveM (127.0.0.1:13172, jamais exposé sur Internet)
Interface de FiveM (le téléphone)
```

À savoir :

- FiveM doit être lancé sur ton PC et connecté au serveur.
- Le téléphone doit être **ouvert en jeu** pour apparaître (sinon l'image est vide).
- La diffusion ne tourne que lorsqu'une page MyPhone est ouverte, pour ne pas ralentir le jeu.
- Les règles du serveur peuvent interdire cet usage : c'est à toi d'en assumer le risque.

## Installation

Prérequis : [Node.js](https://nodejs.org) 22 ou plus récent. Aucune autre dépendance.

1. Lance FiveM et connecte-toi au serveur.
2. Dans un terminal, depuis le dossier du projet :

   ```bash
   npm start
   ```

3. Au premier lancement, un **mot de passe** s'affiche dans le terminal. Note-le : il
   n'est enregistré que sous forme hachée, impossible à relire (fichier `myphone.config.json`).
4. Ouvre http://localhost:8686 et connecte-toi.
5. Ouvre le téléphone en jeu. Clique sur **Recadrer** et trace un rectangle autour du
   téléphone : la page n'affichera plus que lui (réglage gardé par le navigateur).

## Utilisation

- **Souris** : clic, glisser, molette, comme dans le jeu.
- **Au doigt** (sur téléphone) : un appui = un clic, un glissement = un défilement.
- **Clavier** : clique sur l'image, puis tape ; les touches partent vers le téléphone.
- **Barre du bas** : écris un texte puis « Écrire » pour le taper dans le champ
  sélectionné (pratique sur mobile), et des boutons pour les flèches, Entrée, Effacer et Échap.

## Accéder depuis ton téléphone

Ne redirige **jamais** le port de MyPhone sur ta box Internet. Utilise un VPN privé
comme [Tailscale](https://tailscale.com) (gratuit) :

1. Installe Tailscale sur ton PC et sur ton téléphone, avec le même compte.
2. Lance MyPhone en l'ouvrant au réseau :

   ```bash
   npm start -- --ecoute 0.0.0.0
   ```

3. Sur ton téléphone, ouvre `http://<nom-de-ton-pc>:8686` (le nom est affiché dans
   l'application Tailscale). Windows peut te demander d'autoriser Node.js dans le pare-feu.

Avec `--ecoute 0.0.0.0`, la page est aussi visible sur ton réseau local (Wi-Fi) : le mot
de passe reste obligatoire.

## Options

| Option | Rôle | Par défaut |
|---|---|---|
| `--port` | port de la page MyPhone | `8686` |
| `--ecoute` | adresse d'écoute (`0.0.0.0` pour le réseau) | `127.0.0.1` |
| `--port-fivem` | port du débogueur de FiveM | `13172` |
| `--cible` | morceau d'adresse de la page FiveM à afficher, si la bonne n'est pas trouvée | page racine de l'interface |
| `--nouveau-mot-de-passe` | génère un nouveau mot de passe | |

Avec `npm start`, place les options après `--` : `npm start -- --port 9000`.

## Sécurité

- Le débogueur de FiveM n'est jamais exposé : seul MyPhone, sur ton PC, y accède.
- Mot de passe obligatoire, stocké haché (scrypt). Blocage de 5 minutes après 5 erreurs.
- Session par cookie `HttpOnly` et `SameSite=Strict`, refus des requêtes venant d'un autre site.
- Seules quelques actions sont acceptées (clic, défilement, touche, texte), toutes vérifiées.
