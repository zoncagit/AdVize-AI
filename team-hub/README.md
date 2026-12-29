# Team Hub (prototype prive)
Un petit hub: toi (proprietaire) + Claude + Muse. Donnees d'EXEMPLE seulement.

- Agents: MCP sur `POST /mcp` (header `Authorization: Bearer <cle>`) ou `POST /mcp/k/<cle>`. 4 outils: read_messages, write_message, close_message, list_pending_approval.
- Proprietaire: page web `/` (mot de passe). Seul lui peut Approve / Publier / gerer les cles.
- Modifier un message approuve => approbation annulee. Publier => verifie l'historique (pas de doublon).
- Lancer: `npm install && npm start` (ecoute sur 127.0.0.1:8787). Tests: `npm test`.
- Variables: OWNER_PASSWORD, PORT, HOST, COOKIE_SECURE=1 (derriere HTTPS).
- A remplir: `config/agents.json` (champ "service" de chaque agent).
