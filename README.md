# MyPhone

Accéder à son téléphone GCPhone (FiveM) depuis un navigateur, en direct, pour soi seul.

## Principe

Le téléphone est une page web affichée par FiveM dans le jeu (la « NUI »). FiveM fournit
un débogueur local (port `13172`) qui permet à un programme de **ton PC** de lire cette
page et d'y agir. MyPhone s'appuie dessus :

```
Ton navigateur (PC, ou téléphone via un VPN privé)
   ⇅  connexion authentifiée
Agent MyPhone sur ton PC  ← n'autorise que des actions du téléphone
   ⇅  débogueur FiveM (127.0.0.1:13172, jamais exposé sur Internet)
Page du téléphone dans FiveM
   ⇅
Serveur FiveM
```

Limites à connaître :

- Ça ne marche que si FiveM est lancé sur ton PC et connecté au serveur.
- Le port `13172` donne un contrôle total sur l'interface du jeu : il ne doit **jamais**
  être ouvert sur Internet. Seul l'agent (étape 2) y aura accès.
- Les règles du serveur peuvent interdire cet usage : c'est à toi d'en assumer le risque.

## Étapes

1. **Sonde** (en cours) : identifier la version du téléphone et la façon dont il échange avec le jeu.
2. **Agent** : petit serveur local qui lit les messages et contacts et envoie des SMS, avec une liste fermée d'actions autorisées.
3. **Site** : l'interface web, connectée à l'agent en temps réel.
4. **Accès à distance** (optionnel) : via un VPN privé type Tailscale, sans rien ouvrir sur Internet.

## Étape 1 : lancer la sonde

Prérequis : [Node.js](https://nodejs.org) 22 ou plus récent.

1. Lance FiveM et connecte-toi au serveur.
2. Dans un terminal, depuis le dossier du projet :

   ```bash
   node scripts/sonde.mjs
   ```

3. Pendant la minute d'écoute, ouvre le téléphone en jeu et passe dans Messages, Contacts
   et Appels. Envoie-toi un SMS si tu peux.
4. À la fin, le fichier `sonde-resultat.json` est créé.

La sonde ne fait que lire. Elle n'enregistre **aucun** texte de message, numéro ou nom de
contact : seulement le nom des champs et leur type. Elle retire tout ce qu'elle a installé
dans la page en se terminant.

Options :

| Option | Rôle | Par défaut |
|---|---|---|
| `--ressource` | nom de la ressource du téléphone sur le serveur | `gcphone` |
| `--port` | port du débogueur de FiveM | `13172` |
| `--duree` | durée d'écoute en secondes | `60` |
| `--sortie` | fichier de résultat | `sonde-resultat.json` |

Si le téléphone n'est pas trouvé, la sonde affiche la liste des interfaces du serveur et
propose le bon nom à passer avec `--ressource`.
