# LIFE OS (poche)

Version de LIFE OS qui vit **uniquement dans le téléphone** : aucune installation depuis l'App Store, aucun compte, aucun serveur pour les données.

- Fichiers statiques (`index.html`, `app.js`, `sw.js`, manifeste, icônes), sans étape de build.
- Données chiffrées (AES-GCM 256, clé dérivée du code à 6 chiffres par PBKDF2-SHA-256, 310 000 tours) et rangées dans IndexedDB.
- Verrouillage automatique après 1 minute en arrière-plan ; délai croissant après 5 codes faux.
- Fonctionne hors ligne grâce au service worker ; aucune donnée n'est envoyée sur le réseau (CSP `connect-src 'self'`).
- Sauvegarde : fichier JSON chiffré à ranger dans Fichiers ou iCloud ; il faut le code pour le restaurer.

## Installer sur iPhone

1. Ouvrir l'adresse de la page dans **Safari**.
2. Bouton Partager, puis **Sur l'écran d'accueil**.
3. Ouvrir LIFE OS depuis l'icône et choisir un code.

## Essayer en local

```sh
cd apps/pocket && python3 -m http.server 8765
```
