# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [0.4.0] - 2026-12-02

### Added
- Administration behind `GLPI_ALLOW_ADMIN`: service levels (`glpi_admin_slm`, `glpi_admin_sla` for SLAs and
  OLAs), calendars (`glpi_admin_calendar_hours`, `glpi_admin_add_holiday`), ITIL categories
  (`glpi_admin_category`), group membership (`glpi_admin_group_member`), user activation
  (`glpi_admin_user_active`) and ticket business rules (`glpi_admin_create_ticket_rule`, created inactive and
  completed before activation; `glpi_admin_rule_active`).
- Read tools: `glpi_list_service_levels`, `glpi_get_calendar`, `glpi_list_ticket_rules`, `glpi_list_group_members`.
- `glpi_bulk_update_tickets`: up to 100 tickets at once.
- Preview and confirm: configuration changes, bulk updates and deletes return a "before -> after" preview and
  a one-time code bound to the user, the arguments and the item's state; nothing changes until it is confirmed.

### Changed
- `glpi_delete_item` is always previewed and confirmed.
- `glpi_create_item` / `glpi_update_item` on configuration itemtypes need `GLPI_ALLOW_ADMIN` and a confirmation;
  profiles, permissions, authentication and system settings are refused.

### Security
- Itemtype checks ignore letter case, as GLPI does. Every rule family except ticket rules (e.g. authorization
  rules), raw rule criteria and actions, webhooks, notification queues, SNMP credentials and external links
  are refused.
- Password, token, authentication source and profile or entity assignment fields are refused on all writes.
- Confirmation codes also cover the resolved changes, and are capped per user.
- Calendar hour changes are rolled back if a new range is refused.
- `glpi_raw_get` decodes paths before checking them and refuses session endpoints.

## [0.3.0] - 2026-12-02

### Added
- Tasks: `glpi_my_tasks` (mine and my groups', across tickets, changes or problems), `glpi_update_task`
  (state, text, time spent, technician or group by name, planning with begin/end) and `glpi_complete_task`.
- Ticket lifecycle: `glpi_respond_solution` (approve or refuse as requester, like GLPI's own buttons),
  `glpi_reopen`, `glpi_update_followup`, `glpi_link_tickets` (linked, duplicate, parent, child) and
  `glpi_link_item` (asset to ticket, change or problem).
- `glpi_item_history`: GLPI's history log of any item, with field names.
- `glpi_create_kb_article`: category by name, entity visibility and a link to the source ticket.
- Discovery: `glpi_describe_itemtype` (search and record fields of any itemtype) and `glpi_advanced_search`
  (any field by ID, uid or localized name; relative dates).
- Prompts: `my_day` and `solution_to_kb`.

## [0.2.0] - 2026-11-09

### Added
- **Names instead of IDs**: users, groups, categories, locations and assets can be given by name in every tool;
  ambiguous names return the candidates so the assistant can ask.
- **Readable text**: GLPI rich text (including entity-encoded "sanitized" content) is returned as compact plain text.
- `glpi_my_tickets`: open items assigned to the current user and their groups, by priority.
- `glpi_sla_at_risk`: items past or near their time-to-own / time-to-resolve targets, with optional OLA.
- `glpi_find_similar`: KB articles, open duplicates and solved tickets (with their solution) for a problem description.
- Attachments: `glpi_list_attachments`, `glpi_get_attachment` (images returned as images), `glpi_upload_attachment`.
- Approvals: `glpi_pending_approvals`, `glpi_list_approvals`, `glpi_request_approval`, `glpi_answer_approval`.
- `glpi_asset_context`: an asset with owner, location, status and ticket history; linked assets in `glpi_get_ticket`.
- `glpi_ticket_stats`: volume, resolution time, time to own and SLA compliance for a date range.
- MCP prompts: `triage`, `daily_summary`, `shift_handover`, `new_incident`, `review_approvals`.
- **Per-user identity** over HTTP: `MCP_ALLOW_USER_TOKENS` (token mode) and `MCP_AUTH_MODE=oauth`, an OAuth 2.1
  authorization server (dynamic client registration, PKCE, rotating refresh tokens, encrypted state) so the server
  works as a claude.ai custom connector and each person acts with their own GLPI rights. Hardened with an
  allow-list of redirect hosts (`MCP_OAUTH_REDIRECT_HOSTS`), RFC 8252 loopback redirects, refresh token reuse
  detection, a maximum sign-in age (`MCP_OAUTH_MAX_GRANT_DAYS`), per-user connection limits and expiry of
  unused clients.
- Automatic fallback to the legacy API for features the High-Level API does not cover yet.

### Changed
- Text search in `glpi_search_tickets` matches the title or the description (legacy API).
- `glpi_search_items` finds users by login, first name or last name.
- Requires Node.js 22+.

### Fixed
- Knowledge base search on the legacy API used the wrong search option (name is option 6, not 1).
- Request timeouts now also cover reading the response body.

## [0.1.0] - 2026-11-04

### Added
- First release: legacy REST API and GLPI 11+ High-Level API backends with auto-detection, ticket/change/problem
  tools, generic item tools, knowledge base search, read-only by default, stdio and Streamable HTTP transports.
