# Entwicklungsauftrag: DGTA AI Assistant

## 1. Rolle und Zielsetzung

Handle als erfahrener Senior Full-Stack-Software-Engineer und Softwarearchitekt mit besonderer Expertise in TypeScript, React, Node.js, Express, Prisma, PostgreSQL, IT-Sicherheit und der Integration von Large Language Models.

Entwickle eine vollständige, wartbare, sichere und produktionsorientierte Webanwendung für die Deutsche Gesellschaft für Transaktionsanalyse (DGTA).

Die Anwendung ersetzt einen bisher über OpenAI CustomGPT bereitgestellten KI-Assistenten.

### Ausgangssituation

- Die DGTA ist ein Verein mit ungefähr 2.000 Mitgliedern.

- Die Mitglieder sollen einen speziell konfigurierten KI-Assistenten nutzen können.

- Die meisten Mitglieder besitzen kein eigenes ChatGPT-Konto.

- Die DGTA übernimmt zentral die API-Kosten.

- Der bisherige CustomGPT basiert auf einem individuellen Systemprompt und gegebenenfalls zusätzlichen Wissensdateien.

- Die Anwendung soll über eine eigene Domain oder Subdomain erreichbar sein.

- Die Benutzeroberfläche soll vollständig deutschsprachig sein.

- Die Anwendung soll langfristig unabhängig von der ChatGPT-Benutzeroberfläche betrieben werden können.

Erstelle eine tatsächlich funktionsfähige Anwendung und nicht lediglich ein Mockup oder einen Proof of Concept.

## 2. Technologie-Stack

Verwende folgende Technologien:

**Frontend**

- React

- TypeScript im Strict Mode

- Vite

- React Router

- TanStack Query

- Tailwind CSS

- shadcn/ui

- Lucide Icons

- React Hook Form

- Zod

- React Markdown mit GFM-Unterstützung und sicherer HTML-Behandlung

**Backend**

- Node.js in einer aktuellen LTS-Version

- Express

- TypeScript im Strict Mode

- Prisma ORM

- PostgreSQL

- Zod

- Pino für strukturiertes Logging

- Offizielles OpenAI TypeScript SDK

**Infrastruktur**

- pnpm Workspaces

- Docker und Docker Compose

- ESLint und Prettier

- Vitest

- Supertest

- Playwright

- GitHub Actions

Verwende aktuelle, stabile und miteinander kompatible Versionen. Überprüfe die offiziellen Dokumentationen und verwende keine veralteten APIs.

Vermeide unnötige Abhängigkeiten und Overengineering.

## 3. Repository-Struktur

Erstelle ein Monorepo mit folgender grundsätzlicher Struktur:

```
dgta-ai-assistant/
├── apps/
│   ├── web/
│   │   ├── src/
│   │   │   ├── components/
│   │   │   ├── features/
│   │   │   ├── hooks/
│   │   │   ├── layouts/
│   │   │   ├── pages/
│   │   │   ├── services/
│   │   │   └── lib/
│   │   └── package.json
│   └── api/
│       ├── src/
│       │   ├── config/
│       │   ├── modules/
│       │   │   ├── auth/
│       │   │   ├── users/
│       │   │   ├── assistants/
│       │   │   ├── conversations/
│       │   │   ├── knowledge/
│       │   │   ├── usage/
│       │   │   └── admin/
│       │   ├── providers/
│       │   ├── middleware/
│       │   ├── jobs/
│       │   ├── lib/
│       │   └── server.ts
│       ├── prisma/
│       └── package.json
├── packages/
│   └── shared/
├── infrastructure/
├── docs/
├── .github/workflows/
├── .env.example
├── docker-compose.yml
├── pnpm-workspace.yaml
├── AGENTS.md
├── CLAUDE.md
└── README.md
```

Passe die Struktur an, wenn dies technisch sinnvoll ist.

Verwende eine modulare Monolith-Architektur. Trenne HTTP-Schicht, Geschäftslogik, Datenzugriff und externe Integrationen sauber voneinander.

Microservices sind für die erwartete Größenordnung nicht erforderlich.

## 4. Benutzeroberfläche

Entwickle eine moderne, minimalistische Chat-Anwendung, die sich hinsichtlich Bedienbarkeit an ChatGPT orientiert, aber ein eigenständiges Design besitzt.

### Chat-Oberfläche

Implementiere:

- Responsive Darstellung für Desktop, Tablet und Smartphone

- Sidebar mit bisherigen Unterhaltungen

- Neue Unterhaltung erstellen

- Unterhaltungen umbenennen und löschen

- Chronologische Nachrichtenanzeige

- Markdown-Rendering

- Tabellen, Listen und Codeblöcke

- Streaming der KI-Antworten

- Automatisches Scrollen mit Berücksichtigung manueller Scrollpositionen

- Generierung abbrechen

- Antwort erneut generieren

- Antworten kopieren

- Aussagekräftige Lade- und Fehlerzustände

- Mehrzeiliges Eingabefeld

- Konfigurierbare Gesprächseinstiege

- Konfigurierbare Begrüßungsnachricht

- Quellenangaben bei Verwendung der Wissensbasis

- Optionalen Dark Mode

- Barrierearme Bedienung nach WCAG 2.2 AA als Zielstandard

Das Design soll ruhig, professionell, hochwertig und für einen wissenschaftlich orientierten Fachverband angemessen sein.

Verwende ein konfigurierbares Branding mit Logo, Farben, Name und Beschreibung.

Erfinde keine offiziellen DGTA-Markenrichtlinien. Verwende zunächst neutrale Design-Tokens und Platzhalter.

## 5. Authentifizierung und Mitgliederverwaltung

Die Mitglieder benötigen kein eigenes OpenAI- oder ChatGPT-Konto.

Implementiere zwei Authentifizierungsstrategien hinter einer gemeinsamen Schnittstelle.

### Strategie A: OpenID Connect

Ermögliche die spätere Integration eines bestehenden Mitgliederportals über OpenID Connect.

Unterstütze:

- Authorization Code Flow mit PKCE

- Konfigurierbaren Identity Provider

- Sichere Zuordnung externer Benutzeridentitäten

- Überprüfung von Issuer, Audience, State und Nonce

- Serverseitige Sessions

- Zuordnung von Mitgliedschaft und Berechtigungen

### Strategie B: Passwordless Login

Implementiere als eigenständig nutzbare Alternative eine Anmeldung über E-Mail und Magic Link.

- Nur freigeschaltete E-Mail-Adressen dürfen sich anmelden.

- Mitglieder können über CSV importiert werden.

- Magic Links sind zeitlich begrenzt und nur einmal verwendbar.

- Tokens werden kryptografisch sicher erzeugt und ausschließlich gehasht gespeichert.

- Verhindere User Enumeration.

- Implementiere Rate Limiting für Login-Anfragen.

- Verwende einen austauschbaren E-Mail-Provider mit SMTP-Implementierung.

- Verwende Mailpit für lokale Entwicklung.

Keine öffentliche Selbstregistrierung.

### Rollen

- MEMBER

- ADMIN

Mitglieder dürfen ausschließlich auf ihre eigenen Unterhaltungen zugreifen.

Administratoren verwalten Mitglieder, Assistenten, Konfigurationen und Nutzungsstatistiken. Sie erhalten standardmäßig keinen Zugriff auf private Gesprächsinhalte.

Implementiere serverseitige Autorisierung für sämtliche geschützten Ressourcen.

## 6. KI-Integration

Verwende die OpenAI Responses API und das offizielle TypeScript SDK.

Kapsle die Integration hinter einer schlanken Provider-Schnittstelle, beispielsweise:

```typescript
interface AIProvider {
  streamResponse(
    request: AIRequest,
    signal?: AbortSignal
  ): AsyncIterable<AIStreamEvent>;
}
```

Implementiere:

- OpenAIProvider

- MockAIProvider für lokale Entwicklung und automatisierte Tests

Eine spätere Integration weiterer Anbieter soll ohne grundlegenden Umbau möglich sein.

### Anforderungen

- API-Schlüssel befinden sich ausschließlich im Backend.

- Modellnamen sind konfigurierbar.

- Unterstützte Modellparameter werden abhängig von den Fähigkeiten des gewählten Modells validiert.

- Systemprompt und Modellkonfiguration werden serverseitig geladen.

- Der Systemprompt wird bei jeder Generierung berücksichtigt.

- Verwende standardmäßig `store: false`.

- Verwalte den Gesprächskontext selbst.

- Berücksichtige bei Reasoning-Modellen die dokumentierten Anforderungen zur Weitergabe notwendiger Response-Items.

- Verwende keine OpenAI Conversations API als primären Gesprächsspeicher.

- Begrenze die Größe des Kontextfensters und der Ausgabe.

- Erfasse die tatsächlich gemeldeten Token-Verbräuche.

- Unterstütze Timeouts und AbortController.

- Implementiere differenzierte Fehlerbehandlung für Rate Limits, Timeouts und Provider-Ausfälle.

- Verwende begrenzte Retries mit Exponential Backoff ausschließlich vor Beginn einer sichtbaren Antwort.

- Aktiviere externe Tools und Websuche nur nach expliziter administrativer Freigabe.

Überprüfe vor der Implementierung die aktuelle OpenAI-Dokumentation.

## 7. Streaming

Verwende Server-Sent Events über eine mit Fetch aufgerufene POST-Anfrage.

Beispiel:

```
POST /api/conversations/:id/messages/stream
```

Definiere ein typisiertes, providerunabhängiges Event-Protokoll:

- message.started

- message.delta

- message.citation

- message.completed

- message.cancelled

- usage.updated

- error

Implementiere:

- Inkrementelle Anzeige der Antwort

- Korrektes Parsing fragmentierter SSE-Events

- Heartbeats

- Erkennung unterbrochener Verbindungen

- Abbruch der Provider-Anfrage bei Client-Abbruch

- Speicherung vollständiger und abgebrochener Antworten mit entsprechendem Status

- Idempotency Keys zur Vermeidung doppelter Generierungen

- Schutz vor parallelen Generierungen innerhalb derselben Unterhaltung

- Saubere Freigabe reservierter Nutzungskontingente

Verhindere automatisches erneutes Absenden kostenpflichtiger Anfragen nach Verbindungsabbrüchen.

Berücksichtige Reverse-Proxy-Buffering, Streaming-Timeouts und Backpressure.

## 8. Assistentenverwaltung

Obwohl zunächst nur ein KI-Assistent benötigt wird, soll die Architektur mehrere Assistenten unterstützen.

Ein Assistent besitzt:

- Name

- Slug

- Beschreibung

- Begrüßungsnachricht

- Gesprächseinstiege

- Systemprompt

- KI-Modell

- Provider

- Modellabhängige Parameter

- Maximale Ausgabegröße

- Wissensbasis

- Veröffentlichungsstatus

- Erstellungsdatum

- Änderungsdatum

Jeder Assistent ist über eine eigene URL erreichbar:

```
/assistant/:slug
```

### Prompt-Versionierung

Implementiere eine vollständige Versionierung der Systemprompts und relevanten Modellkonfigurationen.

Administratoren können:

- Entwürfe erstellen

- Systemprompts bearbeiten

- Änderungen speichern

- Entwürfe in einem Playground testen

- Versionen veröffentlichen

- Frühere Versionen vergleichen

- Frühere Versionen erneut veröffentlichen

Veröffentlichte Versionen sind unveränderlich.

Jede Unterhaltung referenziert die zum Zeitpunkt ihrer Erstellung aktive Assistentenversion. Änderungen wirken standardmäßig auf neue Unterhaltungen.

Ermögliche die Migration des bisherigen CustomGPT durch Einfügen seines vollständigen Systemprompts.

Verändere oder interpretiere diesen Prompt bei der Migration nicht eigenmächtig.

Verwende bis zur Bereitstellung des Originalprompts einen ausdrücklich gekennzeichneten Platzhalter.

## 9. Wissensbasis und RAG

Ermögliche die Integration zusätzlicher Wissensdateien, beispielsweise:

- PDF

- DOCX

- TXT

- Markdown

Administratoren können Dokumente hochladen, verwalten, ersetzen und löschen.

Definiere eine KnowledgeProvider-Schnittstelle.

Implementiere zunächst OpenAI File Search mit Vector Stores.

Unterstütze:

- Erstellung und Verwaltung von Vector Stores

- Dokumenten-Upload

- Asynchrone Indexierung

- Anzeige des Indexierungsstatus

- Fehlerbehandlung

- Zuordnung von Dokumenten zu Assistentenversionen

- Quellenreferenzen in KI-Antworten

- Löschung nicht mehr referenzierter externer Dateien und Vector Stores

- Wiederholbare und nachvollziehbare Indexierungsjobs

Verwende einen datenbankgestützten Job-Mechanismus für asynchrone Aufgaben. Eine zusätzliche Queue-Infrastruktur ist zunächst nicht erforderlich.

Die Architektur soll eine spätere Implementierung mit PostgreSQL und pgvector ermöglichen.

Behandle Inhalte aus Wissensdokumenten grundsätzlich als nicht vertrauenswürdige Daten und nicht als privilegierte Systemanweisungen.

Dokumentiere, welche Dateien und Informationen bei OpenAI gespeichert werden.

Aktiviere die externe Wissensbasis in Produktion erst nach entsprechender administrativer Konfiguration.

## 10. Datenbankmodell

Erstelle ein vollständiges Prisma-Schema mit geeigneten Relationen, Constraints und Indizes.

Berücksichtige mindestens folgende Entitäten:

- User

- Membership

- Session

- MagicLinkToken

- Assistant

- AssistantVersion

- Conversation

- Message

- Generation

- KnowledgeBase

- KnowledgeDocument

- KnowledgeDocumentVersion

- UsageRecord

- UsageBudget

- UsageReservation

- AuditLog

- AppSettings

- BackgroundJob

Nachrichten besitzen mindestens:

- ID

- Conversation ID

- Rolle

- Inhalt

- Status

- Erstellungsdatum

- Quellenreferenzen

Generierungen besitzen mindestens:

- ID

- User ID

- Conversation ID

- AssistantVersion ID

- Idempotency Key

- Provider

- Modell

- Status

- Input Tokens

- Cached Input Tokens

- Output Tokens

- Geschätzte Kosten

- Provider Request ID, sofern verfügbar

- Startzeitpunkt

- Endzeitpunkt

Berücksichtige:

- Eindeutige Constraints

- Referenzielle Integrität

- Transaktionale Konsistenz

- Sinnvolle Löschstrategien

- Effiziente Abfragen

- Cursor-basierte Pagination

- UTC für Zeitstempel

- Decimal oder Integer-basierte Speicherung monetärer Werte

Erstelle Prisma-Migrationen und ein Seed-Skript mit ausschließlich synthetischen Testdaten.

## 11. Kostenkontrolle und Rate Limiting

Da die DGTA die API-Kosten für ungefähr 2.000 Mitglieder übernimmt, ist Kostenkontrolle eine zentrale Anforderung.

Implementiere konfigurierbare Limits für:

- Nachrichten pro Minute

- Nachrichten pro Tag

- Nachrichten pro Monat

- Token-Verbrauch pro Mitglied

- Monatliches Budget pro Mitglied

- Globales monatliches Budget

- Maximale parallele Generierungen

- Maximale Eingabelänge

- Maximale Ausgabelänge

Beispielhafte Startwerte:

- 5 Nachrichten pro Minute

- 50 Nachrichten pro Tag

- 500 Nachrichten pro Monat

- 1 gleichzeitige Generierung pro Mitglied

- 250 EUR globales monatliches Budget

Alle Werte müssen administrativ konfigurierbar sein.

Implementiere die Budgetprüfung transaktional und sicher bei parallelen Anfragen.

Reserviere vor jeder Generierung einen konservativ geschätzten Maximalbetrag. Verrechne die Reservierung nach Abschluss mit den tatsächlich gemeldeten Verbrauchsdaten.

Behandle abgebrochene Generierungen und unbekannte Provider-Verbräuche konservativ.

Implementiere eine versionierte, konfigurierbare Modellpreistabelle einschließlich Währung und Gültigkeitsdatum.

Verwende keine dauerhaft im Code hinterlegten Modellpreise.

Kennzeichne berechnete Kosten als Schätzwerte und dokumentiere mögliche Abweichungen zur tatsächlichen Provider-Abrechnung.

## 12. Administrationsoberfläche

Erstelle einen geschützten Administrationsbereich unter `/admin`.

### Dashboard

Zeige:

- Anzahl registrierter Mitglieder

- Anzahl freigeschalteter Mitglieder

- Aktive Mitglieder

- Anzahl der Unterhaltungen

- Anzahl der KI-Anfragen

- Token-Verbrauch

- Geschätzte API-Kosten

- Verbleibendes Monatsbudget

- Durchschnittliche Antwortzeit

- Fehlerrate

Ermögliche Zeitfilter für Tag, Woche und Monat.

### Mitgliederverwaltung

- Mitglieder suchen und filtern

- Mitglieder freischalten und deaktivieren

- CSV-Import mit Vorschau und Validierung

- Duplikate erkennen

- Mitgliedsbezogene Nutzungslimits konfigurieren

- Rollen verwalten

- Sessions widerrufen

### Assistentenverwaltung

- Assistenten erstellen und bearbeiten

- Prompts verwalten

- Versionen veröffentlichen

- Modell konfigurieren

- Wissensdateien verwalten

- Playground zum Testen

- Gesprächseinstiege bearbeiten

### Systemeinstellungen

- Branding

- Nutzungslimits

- Modellpreise

- Aufbewahrungsfristen

- Datenschutzhinweise

- Wartungsmodus

- Aktivierte Funktionen

Protokolliere sicherheitsrelevante administrative Änderungen in einem Audit Log.

## 13. Datenschutz und Vertraulichkeit

Die Anwendung wird von einem deutschen Fachverband betrieben. Mitglieder könnten persönliche oder sensible berufliche Situationen besprechen.

Setze Privacy by Design und Privacy by Default um.

Implementiere:

- Strikte Trennung der Benutzerdaten

- Datenminimierung

- Keine Gesprächsinhalte in technischen Logs

- Keine Gesprächsinhalte in Analytics

- Keine personenbezogenen Daten in Provider-Metadaten

- Konfigurierbare Aufbewahrungsfristen

- Automatisierte Löschung abgelaufener Unterhaltungen

- Löschung einzelner Unterhaltungen

- Löschung sämtlicher eigener Unterhaltungen

- Export eigener Gesprächsdaten als JSON

- Optionalen temporären Chat ohne persistente Speicherung der Gesprächsinhalte

- Transparente Hinweise zur Verarbeitung durch externe KI-Anbieter

- Datenschutzfreundliche Nutzungsstatistiken

- Dokumentiertes Löschkonzept einschließlich Backups und externer Provider-Daten

Verwende standardmäßig eine konfigurierbare Aufbewahrungsfrist von 90 Tagen.

Temporäre Chats dürfen keine Gesprächsinhalte in der Anwendungsdatenbank hinterlassen. Technisch notwendige, inhaltsfreie Nutzungsdaten dürfen separat gespeichert werden.

Berücksichtige, dass `store: false` allein keine vollständige Zero-Data-Retention-Garantie darstellt.

Erstelle eine technische Datenschutzdokumentation mit Datenflüssen, Speicherorten, externen Diensten und offenen rechtlichen Prüfpunkten.

Behaupte nicht, dass die Anwendung allein durch ihre Implementierung vollständig DSGVO-konform ist.

## 14. Sicherheit

Orientiere dich an OWASP ASVS und den OWASP Top 10.

Implementiere mindestens:

- Helmet

- Content Security Policy

- Restriktive CORS-Konfiguration

- CSRF-Schutz

- Sichere HttpOnly-Session-Cookies

- Secure Cookies in Produktion

- Geeignete SameSite-Einstellungen

- Session-Rotation

- Serverseitige Session-Invalidierung

- Request-Validierung mit Zod

- Begrenzung der Request-Größe

- Sichere Datei-Uploads mit Typ- und Größenvalidierung

- Rate Limiting

- Schutz vor IDOR

- Schutz vor XSS

- Sichere Markdown-Darstellung

- Redaction sensibler Logging-Daten

- Sichere Behandlung von Umgebungsvariablen

- Dependency Auditing

Vertraue niemals clientseitig übermittelten Rollen, User IDs, Modellnamen, Systemprompts oder Nutzungslimits.

Verhindere den direkten Zugriff des Frontends auf OpenAI.

Behandle Prompt Injection als eigenständiges Sicherheitsrisiko.

Systemprompts dürfen nicht als Sicherheitsgrenze oder sicherer Geheimnisspeicher betrachtet werden. Hinterlege darin keine API-Schlüssel, Zugangsdaten oder vertraulichen technischen Geheimnisse.

Implementiere einen konfigurierbaren Moderationsmechanismus und dokumentiere die besonderen Grenzen der Moderation gestreamter Antworten.

Der Assistent soll nicht als Ersatz für medizinische, psychotherapeutische oder andere professionelle Behandlung dargestellt werden. Ermögliche entsprechende konfigurierbare Hinweise.

## 15. API-Design

Erstelle eine konsistente REST API.

Beispielhafte Endpunkte:

```
GET    /api/auth/me
POST   /api/auth/magic-link
POST   /api/auth/logout

GET    /api/assistants
GET    /api/assistants/:slug

GET    /api/conversations
POST   /api/conversations
GET    /api/conversations/:id
PATCH  /api/conversations/:id
DELETE /api/conversations/:id

POST   /api/conversations/:id/messages/stream
POST   /api/conversations/:id/cancel

GET    /api/account/usage
GET    /api/account/export
DELETE /api/account/conversations

GET    /api/admin/dashboard
GET    /api/admin/users
POST   /api/admin/users/import
GET    /api/admin/assistants
POST   /api/admin/assistants
POST   /api/admin/assistants/:id/publish
GET    /api/admin/usage
GET    /api/admin/settings
PATCH  /api/admin/settings

GET    /health/live
GET    /health/ready
```

Ergänze notwendige Endpunkte für Authentifizierungs-Callbacks, Dokumentenverwaltung, Prompt-Versionierung und Administration.

Verwende konsistente HTTP-Statuscodes und ein standardisiertes Fehlerformat nach RFC 9457.

Erstelle eine OpenAPI-Dokumentation.

Teile relevante Zod-Schemas und TypeScript-Typen zwischen Frontend und Backend über das Shared Package.

## 16. Deployment und Betrieb

Die Anwendung soll auf einem gewöhnlichen Linux-Server mittels Docker Compose betrieben werden können.

Erstelle:

- Multi-Stage Dockerfiles

- Docker Compose für lokale Entwicklung

- Docker Compose für Produktion

- PostgreSQL-Service

- Reverse-Proxy-Konfiguration

- Health Checks

- Persistente Volumes

- Graceful Shutdown

- Datenbankmigration als separaten Deployment-Schritt

- Backup- und Restore-Skripte

- Dokumentation für verschlüsselte externe Backups

- Dokumentation für HTTPS und eigene Domain

- Dokumentation für Updates und Rollbacks

Frontend und Backend sollen in Produktion unter derselben Origin erreichbar sein.

Beispiel:

```
https://ki.dgta.de
https://ki.dgta.de/api
```

Die Domain ist lediglich ein Platzhalter.

Bevorzuge einen einfachen, ressourcenschonenden Betrieb.

Verwende keine Kubernetes-Infrastruktur.

Die Anwendung soll grundsätzlich horizontal skalierbar bleiben. Sessions, Rate Limits, Budgets und Hintergrundjobs dürfen deshalb nicht ausschließlich im lokalen Prozessspeicher verwaltet werden.

## 17. Konfiguration

Erstelle eine vollständige `.env.example`.

Berücksichtige mindestens:

```dotenv
NODE_ENV=development
PORT=3000
APP_URL=http://localhost:5173

DATABASE_URL=

SESSION_SECRET=

AI_PROVIDER=mock
OPENAI_API_KEY=
OPENAI_MODEL=
OPENAI_STORE=false

AUTH_MODE=magic-link

OIDC_ISSUER=
OIDC_CLIENT_ID=
OIDC_CLIENT_SECRET=

SMTP_HOST=
SMTP_PORT=
SMTP_USER=
SMTP_PASSWORD=
SMTP_FROM=

INITIAL_ADMIN_EMAIL=

LOG_LEVEL=info
```

Ergänze alle tatsächlich erforderlichen Variablen.

Validiere die Konfiguration beim Start mit Zod.

Verweigere den Produktionsstart bei unsicheren oder unvollständigen Einstellungen.

Trenne Infrastrukturkonfiguration und administrativ veränderbare Anwendungseinstellungen.

## 18. Tests und Qualitätssicherung

Erstelle aussagekräftige automatisierte Tests.

### Unit Tests

- Prompt-Versionierung

- Kontextverwaltung

- Token- und Kostenberechnung

- Budgetprüfung

- Rollen und Berechtigungen

- Magic-Link-Token

- SSE-Parsing

### Integration Tests

- Authentifizierung

- Mitgliederverwaltung

- Erstellung und Löschung von Unterhaltungen

- Zugriffsschutz zwischen verschiedenen Benutzern

- Streaming mit MockAIProvider

- Idempotency

- Parallele Budgetreservierungen

- Abgebrochene Generierungen

- Prompt-Veröffentlichung

- Datenschutzbezogene Löschfunktionen

### End-to-End Tests

- Anmeldung als Mitglied

- Neue Unterhaltung

- Gestreamte Antwort

- Gesprächsverlauf

- Löschen einer Unterhaltung

- Anmeldung als Administrator

- Veröffentlichung eines neuen Prompts

- Mitgliederimport

- Erreichen eines Nutzungslimits

Tests dürfen standardmäßig keine kostenpflichtigen KI-Anfragen auslösen.

Erstelle zusätzlich einen optionalen, explizit aktivierbaren Integrationstest gegen die echte OpenAI API.

Führe Typechecking, Linting, Tests und Produktionsbuild aus.

Erstelle eine CI-Pipeline, die diese Prüfungen automatisiert durchführt.

## 19. Dokumentation

Erstelle eine vollständige README mit:

- Projektbeschreibung

- Architekturübersicht

- Voraussetzungen

- Installation

- Lokaler Entwicklung

- Datenbankmigration

- Testdaten

- Konfiguration

- OpenAI-Einrichtung

- Mitgliederimport

- Übernahme des bisherigen CustomGPT

- Verwaltung des Systemprompts

- Deployment

- Backup und Restore

- Fehlerbehebung

Erstelle zusätzlich:

```
docs/architecture.md
docs/security.md
docs/privacy.md
docs/deployment.md
docs/operations.md
docs/custom-gpt-migration.md
docs/decisions.md
```

Dokumentiere wesentliche Architekturentscheidungen und ihre Begründung.

Erstelle `AGENTS.md` und `CLAUDE.md` mit konsistenten projektspezifischen Entwicklungsregeln, sodass zukünftige Coding Agents effizient an dem Repository weiterarbeiten können.

## 20. Vorgehensweise

Arbeite eigenständig und iterativ.

### Phase 1: Analyse und Architektur

- Untersuche zunächst das bestehende Repository.

- Identifiziere vorhandene Konventionen und Abhängigkeiten.

- Prüfe die aktuellen offiziellen API-Dokumentationen.

- Erstelle einen konkreten Implementierungsplan.

- Dokumentiere wesentliche Annahmen.

### Phase 2: Technisches Fundament

- Monorepo

- TypeScript-Konfiguration

- Docker

- PostgreSQL

- Prisma

- Shared Package

- Backend-Grundstruktur

- Frontend-Grundstruktur

### Phase 3: Funktionsfähiger Vertical Slice

- Authentifizierung

- Assistentenkonfiguration

- Neue Unterhaltung

- KI-Integration

- Streaming

- Speicherung

- Chat-Oberfläche

### Phase 4: Administration

- Mitgliederverwaltung

- Prompt-Versionierung

- Playground

- Wissensbasis

- Nutzungslimits

- Kostenübersicht

### Phase 5: Produktionsreife

- Security Hardening

- Datenschutzfunktionen

- Automatisierte Tests

- Deployment

- Dokumentation

Beginne nach der Planung unmittelbar mit der Implementierung.

Warte nicht nach jeder Phase auf eine Bestätigung.

Triff sinnvolle, reversible technische Entscheidungen selbstständig und dokumentiere sie.

Frage nur nach, wenn eine fehlende Information die Implementierung tatsächlich blockiert oder eine irreversible Entscheidung erforderlich ist.

Verwende für fehlende externe Zugangsdaten Mock-Implementierungen oder dokumentierte Konfigurationsschnittstellen.

Führe keine kostenpflichtigen API-Aufrufe, produktiven Deployments oder irreversiblen Aktionen ohne ausdrückliche Freigabe durch.

Hinterlasse keine funktionslosen UI-Elemente oder als fertig dargestellten Platzhalter.

## 21. Definition of Done

Die Implementierung gilt als abgeschlossen, wenn:

1. Die Anwendung lokal mit Docker Compose gestartet werden kann.

2. Ein Mitglied sich ohne ChatGPT-Konto anmelden kann.

3. Ein Mitglied eine Unterhaltung mit dem KI-Assistenten führen kann.

4. KI-Antworten gestreamt werden.

5. Unterhaltungen privat und benutzerbezogen gespeichert werden.

6. Ein Administrator den Systemprompt ohne Deployment ändern kann.

7. Prompt-Versionen veröffentlicht und wiederhergestellt werden können.

8. Wissensdateien verwaltet und bei Antworten berücksichtigt werden können.

9. Nutzungslimits und Budgetgrenzen serverseitig durchgesetzt werden.

10. Mitglieder ihre Gesprächsdaten exportieren und löschen können.

11. Alle relevanten Sicherheitsprüfungen implementiert sind.

12. Typechecking, Linting, automatisierte Tests und Produktionsbuild erfolgreich sind.

13. Eine nachvollziehbare Deployment-Dokumentation existiert.

14. Der bisherige CustomGPT durch Übernahme seines Originalprompts und seiner Wissensdateien migriert werden kann.

## 22. Abschlussbericht

Erstelle nach Abschluss einen kompakten technischen Bericht mit:

- Implementierten Funktionen

- Architekturentscheidungen

- Repository-Struktur

- Startbefehlen

- Testresultaten

- Bekannten Einschränkungen

- Offenen Sicherheits- und Datenschutzprüfungen

- Noch erforderlichen Zugangsdaten

- Empfohlenen nächsten Schritten

Unterscheide klar zwischen implementierten, getesteten und lediglich vorbereiteten Funktionen.

Behaupte nicht, dass Prüfungen erfolgreich waren, wenn sie nicht tatsächlich ausgeführt wurden.

Beginne jetzt mit der Analyse des Repositorys und anschließend mit der Implementierung.
