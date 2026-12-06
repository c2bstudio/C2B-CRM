"""Generates the C2B CRM schema and tech-stack diagrams as self-contained HTML/SVG.

    python docs/diagrams/src/build_diagrams.py

Writes docs/diagrams/*.html. Tokens come from the `c2b` diagram-design profile
(warm paper, ink #141414, orange accent darkened to #cc3500 for 4.5:1 text).
"""
from pathlib import Path

OUT = Path(__file__).resolve().parent.parent

PAPER = '#f6f4ef'
INK = '#141414'
MUTED = '#3d3d3b'
SOFT = '#6b665d'
ACC = '#cc3500'
ACC_TINT = 'rgba(217,56,0,0.08)'
LINK = '#2e5aa8'


def ink(a):
    return f'rgba(20,20,20,{a})'


SANS = "'Geist', sans-serif"
MONO = "'Geist Mono', monospace"

FONT_LINK = ('<link href="https://fonts.googleapis.com/css2?family=Instrument+Serif:ital@0;1'
             '&family=Geist:wght@400;500;600&family=Geist+Mono:wght@400;500;600&display=swap" rel="stylesheet">')


def page(slug, eyebrow, title, desc, vb_w, vb_h, body, caption):
    return f'''<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>{title} · C2B CRM</title>
  {FONT_LINK}
  <style>
    *, *::before, *::after {{ box-sizing: border-box; margin: 0; padding: 0; }}
    :root {{
      --color-paper: {PAPER};
      --color-ink: {INK};
      --color-muted: {MUTED};
      --color-soft: {SOFT};
      --color-accent: {ACC};
      --font-sans: 'Geist', system-ui, sans-serif;
      --font-serif: 'Instrument Serif', serif;
      --font-mono: 'Geist Mono', ui-monospace, monospace;
    }}
    body {{
      font-family: var(--font-sans);
      background: var(--color-paper);
      color: var(--color-ink);
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 3rem 2rem;
    }}
    .frame {{ max-width: 1240px; width: 100%; }}
    .eyebrow {{
      font-family: var(--font-mono);
      font-size: 0.66rem;
      font-weight: 500;
      letter-spacing: 0.18em;
      text-transform: uppercase;
      color: var(--color-muted);
      margin-bottom: 0.5rem;
    }}
    h1 {{
      font-family: var(--font-serif);
      font-size: clamp(1.5rem, 2.4vw + 0.75rem, 2rem);
      font-weight: 400;
      letter-spacing: -0.02em;
      line-height: 1.15;
      margin-bottom: 1.5rem;
    }}
    svg {{ width: 100%; min-width: 960px; display: block; }}
    .caption {{
      margin-top: 1.25rem;
      padding-top: 0.75rem;
      border-top: 1px solid rgba(20,20,20,0.12);
      font-family: var(--font-mono);
      font-size: 0.72rem;
      line-height: 1.6;
      color: var(--color-soft);
      max-width: 72ch;
    }}
  </style>
</head>
<body>
  <div class="frame">
    <p class="eyebrow">{eyebrow}</p>
    <h1>{title}</h1>

    <svg viewBox="0 0 {vb_w} {vb_h}" xmlns="http://www.w3.org/2000/svg" role="img" aria-labelledby="{slug}-title {slug}-desc">
      <title id="{slug}-title">{title}</title>
      <desc id="{slug}-desc">{desc}</desc>
      <defs>
        <pattern id="dots" width="22" height="22" patternUnits="userSpaceOnUse">
          <circle cx="1" cy="1" r="0.9" fill="{ink(0.10)}"/>
        </pattern>
        <marker id="arrow" markerWidth="8" markerHeight="6" refX="7" refY="3" orient="auto"><polygon points="0 0, 8 3, 0 6" fill="{MUTED}"/></marker>
        <marker id="arrow-accent" markerWidth="8" markerHeight="6" refX="7" refY="3" orient="auto"><polygon points="0 0, 8 3, 0 6" fill="{ACC}"/></marker>
        <marker id="arrow-link" markerWidth="8" markerHeight="6" refX="7" refY="3" orient="auto"><polygon points="0 0, 8 3, 0 6" fill="{LINK}"/></marker>
      </defs>

      <rect width="100%" height="100%" fill="{PAPER}"/>
{body}
    </svg>
    <p class="caption">{caption}</p>
  </div>
</body>
</html>
'''


def mask_w(text, size=8, track=0.06):
    w = len(text) * size * (0.6 + track) + 10
    return int((w + 3) // 4 * 4)


def label(cx, cy, text, color=MUTED, size=8, track=0.06):
    """Masked arrow label centred on (cx, cy); cy is the mask's vertical centre."""
    w = mask_w(text, size, track)
    return (f'      <rect x="{cx - w // 2}" y="{cy - 6}" width="{w}" height="12" rx="2" fill="{PAPER}"/>\n'
            f'      <text x="{cx}" y="{cy + 3}" fill="{color}" font-size="{size}" font-family="{MONO}" '
            f'text-anchor="middle" letter-spacing="{track}em">{text}</text>\n')


# ---------------------------------------------------------------- ER overview

def entity(x, y, w, tag, name, fields, focal=False):
    h = 40 + 20 * len(fields) + 12
    if focal:
        fill, stroke, band, hair, tag_c = 'rgba(217,56,0,0.04)', ACC, 'rgba(217,56,0,0.10)', 'rgba(204,53,0,0.40)', ACC
    else:
        fill, stroke, band, hair, tag_c = '#ffffff', INK, ink(0.04), ink(0.22), MUTED
    s = [f'      <!-- Entity: {name} -->',
         f'      <rect x="{x}" y="{y}" width="{w}" height="{h}" rx="6" fill="{fill}" stroke="{stroke}" stroke-width="1"/>',
         f'      <rect x="{x}" y="{y}" width="{w}" height="40" rx="6" fill="{band}" stroke="none"/>',
         f'      <rect x="{x}" y="{y + 32}" width="{w}" height="8" fill="{band}"/>',
         f'      <line x1="{x}" y1="{y + 40}" x2="{x + w}" y2="{y + 40}" stroke="{hair}" stroke-width="1"/>',
         f'      <text x="{x + 16}" y="{y + 16}" fill="{tag_c}" font-size="8" font-family="{MONO}" letter-spacing="0.14em">{tag}</text>',
         f'      <text x="{x + 16}" y="{y + 32}" fill="{INK}" font-size="14" font-weight="600" font-family="{SANS}">{name}</text>']
    for i, (fname, ftype) in enumerate(fields):
        ty = y + 60 + 20 * i
        s.append(f'      <text x="{x + 16}" y="{ty}" fill="{INK}" font-size="10" font-family="{MONO}">{fname}</text>')
        s.append(f'      <text x="{x + w - 16}" y="{ty}" fill="{MUTED}" font-size="10" font-family="{MONO}" text-anchor="end">{ftype}</text>')
    return '\n'.join(s) + '\n'


def card(x, y, text):
    """Cardinality mark: unmasked bold mono glyph placed beside the line."""
    return (f'      <text x="{x}" y="{y}" fill="{MUTED}" font-size="10" font-family="{MONO}" '
            f'text-anchor="middle" font-weight="600">{text}</text>\n')


def rel_label(cx, cy, text):
    w = mask_w(text, 8, 0.12)
    return (f'      <rect x="{cx - w // 2}" y="{cy - 7}" width="{w}" height="14" rx="2" fill="{PAPER}"/>\n'
            f'      <text x="{cx}" y="{cy + 3}" fill="{MUTED}" font-size="8" font-family="{MONO}" '
            f'text-anchor="middle" letter-spacing="0.12em">{text}</text>\n')


def build_overview():
    W = 240
    b = ['      <rect width="100%" height="100%" fill="url(#dots)" opacity="0.55"/>\n',
         '      <!-- Relationship lines (drawn first) -->\n']
    line = lambda x1, y1, x2, y2: f'      <line x1="{x1}" y1="{y1}" x2="{x2}" y2="{y2}" stroke="{MUTED}" stroke-width="1"/>\n'
    # 1 Agency 1-N Workspace
    b.append(line(280, 140, 420, 140))
    # 2 Workspace N-N User (memberships)
    b.append(line(660, 140, 800, 140))
    # 3 Workspace 1-N Contact
    b.append(line(540, 212, 540, 300))
    # 4 Contact 1-N Conversation
    b.append(line(420, 380, 280, 380))
    # 5 Contact 1-N Deal
    b.append(line(660, 380, 800, 380))
    # 6 Contact 1-N Project
    b.append(line(540, 452, 540, 540))
    # 7 Deal 1 - 0..1 Project
    b.append(f'      <path d="M 920,452 V 608 Q 920,616 912,616 H 660" fill="none" stroke="{MUTED}" stroke-width="1"/>\n')
    # 8 PortalUser N-N Project
    b.append(line(280, 616, 420, 616))

    b.append('      <!-- Cardinality -->\n')
    b += [card(292, 130, '1'), card(408, 130, 'N'),
          card(672, 130, 'N'), card(788, 130, 'N'),
          card(528, 228, '1'), card(528, 294, 'N'),
          card(408, 370, '1'), card(292, 370, 'N'),
          card(672, 370, '1'), card(788, 370, 'N'),
          card(528, 468, '1'), card(528, 534, 'N'),
          card(932, 468, '1'), card(680, 606, '0..1'),
          card(292, 606, 'N'), card(408, 606, 'N')]

    b.append('      <!-- Relationship labels -->\n')
    b += [rel_label(350, 156, 'OWNS'), rel_label(730, 156, 'MEMBERSHIPS'),
          rel_label(580, 256, 'HOLDS'), rel_label(350, 396, 'THREADS'),
          rel_label(730, 396, 'PIPELINE'), rel_label(584, 496, 'DELIVERS'),
          rel_label(790, 632, 'WON DEAL'), rel_label(350, 632, 'PORTAL ACCESS')]

    b.append(entity(40, 60, W, 'ENTITY · PLATFORM', 'Agency',
                    [('# id', 'uuid'), ('name', 'text'), ('plan', 'enum'), ('billing_ref', 'text')]))
    b.append(entity(420, 60, W, 'ENTITY · TENANT BOUNDARY', 'Workspace',
                    [('# id', 'uuid'), ('→ agency_id', 'uuid'), ('name', 'text'),
                     ('slug', 'text · unique'), ('timezone', 'text')], focal=True))
    b.append(entity(800, 60, W, 'ENTITY', 'User',
                    [('# id', 'uuid'), ('email', 'citext · unique'), ('name', 'text'), ('mfa_enabled', 'bool')]))
    b.append(entity(40, 300, W, 'ENTITY', 'Conversation',
                    [('# id', 'uuid'), ('→ contact_id', 'uuid'), ('channel', 'wa · mail · sms'),
                     ('status', 'enum'), ('last_message_at', 'timestamptz')]))
    b.append(entity(420, 300, W, 'ENTITY', 'Contact',
                    [('# id', 'uuid'), ('→ workspace_id', 'uuid'), ('→ company_id', 'uuid'),
                     ('name', 'text'), ('custom', 'jsonb')]))
    b.append(entity(800, 300, W, 'ENTITY', 'Deal',
                    [('# id', 'uuid'), ('→ contact_id', 'uuid'), ('→ stage_id', 'uuid'),
                     ('value_paise', 'bigint'), ('→ owner_id', 'uuid')]))
    b.append(entity(40, 540, W, 'ENTITY · CLIENT LOGIN', 'PortalUser',
                    [('# id', 'uuid'), ('→ contact_id', 'uuid'), ('email', 'citext · unique'), ('last_login_at', 'timestamptz')]))
    b.append(entity(420, 540, W, 'ENTITY', 'Project',
                    [('# id', 'uuid'), ('→ contact_id', 'uuid'), ('→ deal_id', 'uuid · null'),
                     ('status', 'enum'), ('progress', 'smallint')]))

    # Legend
    y = 728
    b.append(f'      <line x1="40" y1="{y}" x2="1040" y2="{y}" stroke="{ink(0.10)}" stroke-width="0.8"/>\n')
    b.append(f'      <text x="40" y="{y + 16}" fill="{MUTED}" font-size="8" font-family="{MONO}" letter-spacing="0.18em">LEGEND</text>\n')
    ly = y + 32
    b.append(f'      <rect x="40" y="{ly}" width="14" height="10" rx="2" fill="rgba(217,56,0,0.04)" stroke="{ACC}" stroke-width="1"/>\n')
    b.append(f'      <text x="60" y="{ly + 8}" fill="{MUTED}" font-size="8.5" font-family="{SANS}">Tenant boundary · RLS key</text>\n')
    b.append(f'      <rect x="200" y="{ly}" width="14" height="10" rx="2" fill="#ffffff" stroke="{INK}" stroke-width="1"/>\n')
    b.append(f'      <text x="220" y="{ly + 8}" fill="{MUTED}" font-size="8.5" font-family="{SANS}">Entity</text>\n')
    b.append(f'      <text x="288" y="{ly + 8}" fill="{INK}" font-size="10" font-family="{MONO}" font-weight="600">#</text>\n')
    b.append(f'      <text x="304" y="{ly + 8}" fill="{MUTED}" font-size="8.5" font-family="{SANS}">Primary key</text>\n')
    b.append(f'      <text x="392" y="{ly + 8}" fill="{INK}" font-size="10" font-family="{MONO}" font-weight="600">→</text>\n')
    b.append(f'      <text x="408" y="{ly + 8}" fill="{MUTED}" font-size="8.5" font-family="{SANS}">Foreign key</text>\n')
    b.append(f'      <text x="500" y="{ly + 8}" fill="{MUTED}" font-size="10" font-family="{MONO}" font-weight="600">1 / N</text>\n')
    b.append(f'      <text x="536" y="{ly + 8}" fill="{MUTED}" font-size="8.5" font-family="{SANS}">Cardinality</text>\n')

    return page('overview', 'Data model · 1 of 4 · Overview', 'C2B CRM · core data model',
                'Entity-relationship overview of the C2B CRM. An agency owns workspaces; the workspace is the tenant boundary '
                'that every table is scoped to by row-level security. Users join workspaces through memberships. Contacts sit in a '
                'workspace and have conversations, deals and projects; a won deal can become a project, and client portal users '
                'get access to projects.',
                1080, 780, ''.join(b),
                'Workspace is the tenant boundary: every table below it carries workspace_id and Postgres row-level security '
                'filters on SET LOCAL app.workspace_id. Workflows, invoices and the audit, usage and job tables are left out here '
                'to keep the map readable; diagrams 2 to 4 show the physical tables.')


# --------------------------------------------------------------- DB schema

def table(x, y, name, rows, indexes=(), focal=False, w=240):
    """rows: (column, [chips], sqltype) or ('+N more columns',)."""
    h = 28 + 24 * len(rows) + (48 if indexes else 0) + (16 * max(0, len(indexes) - 1) if indexes else 0)
    band = ACC_TINT if focal else ink(0.04)
    s = [f'      <!-- Table: {name} -->',
         f'      <rect x="{x}" y="{y}" width="{w}" height="{h}" rx="6" fill="#ffffff" stroke="{INK}" stroke-width="1"/>',
         f'      <rect x="{x}" y="{y}" width="{w}" height="28" rx="6" fill="{band}" stroke="none"/>',
         f'      <rect x="{x}" y="{y + 20}" width="{w}" height="8" fill="{band}"/>',
         f'      <line x1="{x}" y1="{y + 28}" x2="{x + w}" y2="{y + 28}" stroke="{ink(0.22)}" stroke-width="1"/>',
         f'      <text x="{x + 12}" y="{y + 18}" fill="{INK}" font-size="12" font-weight="600" font-family="{SANS}">{name}</text>',
         f'      <rect x="{x + w - 52}" y="{y + 8}" width="40" height="12" rx="2" fill="none" stroke="{ink(0.40)}" stroke-width="0.8"/>',
         f'      <text x="{x + w - 32}" y="{y + 17}" fill="{INK}" opacity="0.8" font-size="8" font-family="{MONO}" text-anchor="middle" letter-spacing="0.08em">TABLE</text>']
    for i, row in enumerate(rows):
        ry = y + 28 + 24 * i
        if i % 2 == 0:
            s.append(f'      <rect x="{x}" y="{ry}" width="{w}" height="24" fill="{ink(0.02)}"/>')
        if len(row) == 1:
            s.append(f'      <text x="{x + 12}" y="{ry + 16}" fill="{MUTED}" font-size="9" font-family="{MONO}">{row[0]}</text>')
            continue
        col, chips, typ = row
        s.append(f'      <text x="{x + 12}" y="{ry + 16}" fill="{INK}" font-size="12" font-family="{SANS}">{col}</text>')
        for j, chip in enumerate(chips):
            cx = x + 124 + 24 * j
            s.append(f'      <rect x="{cx}" y="{ry + 8}" width="20" height="12" rx="2" fill="none" stroke="{ink(0.35)}" stroke-width="0.8"/>')
            s.append(f'      <text x="{cx + 10}" y="{ry + 17}" fill="{INK}" opacity="0.75" font-size="8" font-family="{MONO}" text-anchor="middle">{chip}</text>')
        s.append(f'      <text x="{x + w - 12}" y="{ry + 16}" fill="{MUTED}" font-size="9" font-family="{MONO}" text-anchor="end">{typ}</text>')
    if indexes:
        iy = y + 28 + 24 * len(rows)
        s.append(f'      <line x1="{x}" y1="{iy}" x2="{x + w}" y2="{iy}" stroke="{ink(0.12)}" stroke-width="0.8"/>')
        s.append(f'      <text x="{x + 12}" y="{iy + 14}" fill="{MUTED}" font-size="8" font-family="{MONO}" letter-spacing="0.14em">INDEXES</text>')
        for k, idx in enumerate(indexes):
            s.append(f'      <text x="{x + 12}" y="{iy + 32 + 16 * k}" fill="{MUTED}" font-size="9" font-family="{MONO}">{idx}</text>')
    return '\n'.join(s) + '\n', h


def fk(d, accent=False):
    c, m, sw = (ACC, 'arrow-accent', '1.2') if accent else (MUTED, 'arrow', '1')
    return f'      <path d="{d}" fill="none" stroke="{c}" stroke-width="{sw}" marker-end="url(#{m})"/>\n'


def side_label(line_x, cy, text, side, color=MUTED):
    """Label beside a vertical segment with an 8px gap."""
    w = mask_w(text)
    cx = line_x - 8 - w // 2 if side == 'left' else line_x + 8 + w // 2
    return label(cx, cy, text, color)


def schema_legend(y, w=1040):
    s = [f'      <line x1="40" y1="{y}" x2="{w}" y2="{y}" stroke="{ink(0.10)}" stroke-width="0.8"/>',
         f'      <text x="40" y="{y + 16}" fill="{MUTED}" font-size="8" font-family="{MONO}" letter-spacing="0.18em">LEGEND · LABELS ARE ON DELETE ACTIONS · WORKSPACE_ID AND TIMESTAMPS NOT SHOWN</text>']
    ly = y + 32
    s += [f'      <rect x="40" y="{ly}" width="20" height="12" rx="2" fill="#ffffff" stroke="{INK}" stroke-width="1"/>',
          f'      <text x="68" y="{ly + 9}" fill="{MUTED}" font-size="8.5" font-family="{SANS}">Table</text>',
          f'      <rect x="140" y="{ly}" width="20" height="12" rx="2" fill="none" stroke="{ink(0.35)}" stroke-width="0.8"/>',
          f'      <text x="150" y="{ly + 9}" fill="{INK}" opacity="0.75" font-size="8" font-family="{MONO}" text-anchor="middle">PK</text>',
          f'      <text x="168" y="{ly + 9}" fill="{MUTED}" font-size="8.5" font-family="{SANS}">Constraint chip (PK · FK · UQ · NN)</text>',
          f'      <line x1="360" y1="{ly + 6}" x2="380" y2="{ly + 6}" stroke="{MUTED}" stroke-width="1"/>',
          f'      <text x="388" y="{ly + 9}" fill="{MUTED}" font-size="8.5" font-family="{SANS}">Foreign key, column to column</text>',
          f'      <line x1="560" y1="{ly + 6}" x2="580" y2="{ly + 6}" stroke="{ACC}" stroke-width="1.2"/>',
          f'      <text x="588" y="{ly + 9}" fill="{MUTED}" font-size="8.5" font-family="{SANS}">Destructive delete (focal cascade)</text>']
    return '\n'.join(s) + '\n'


R1, R2 = 60, 340


def rc(top, i):
    """Vertical centre of row i (0-based) in a table whose top is `top`."""
    return top + 40 + 24 * i


def build_tenancy():
    b = ['      <!-- FK connectors (drawn before tables) -->\n']
    # workspaces.agency_id -> agencies.id
    b.append(fk(f'M 400,{rc(R1,1)} H 348 Q 340,{rc(R1,1)} 340,{rc(R1,1)-8} V {rc(R1,0)+8} Q 340,{rc(R1,0)} 332,{rc(R1,0)} H 280'))
    # memberships.workspace_id -> workspaces.id (focal cascade)
    b.append(fk(f'M 640,{rc(R2,1)} H 672 Q 680,{rc(R2,1)} 680,{rc(R2,1)-8} V {rc(R1,0)+8} Q 680,{rc(R1,0)} 672,{rc(R1,0)} H 640', accent=True))
    # memberships.user_id -> users.id
    b.append(fk(f'M 640,{rc(R2,2)} H 712 Q 720,{rc(R2,2)} 720,{rc(R2,2)-8} V {rc(R1,0)+8} Q 720,{rc(R1,0)} 728,{rc(R1,0)} H 760'))
    # sessions.user_id -> users.id
    b.append(fk(f'M 1000,{rc(R2,1)} H 1032 Q 1040,{rc(R2,1)} 1040,{rc(R2,1)-8} V {rc(R1,0)+8} Q 1040,{rc(R1,0)} 1032,{rc(R1,0)} H 1000'))

    b.append('      <!-- FK labels -->\n')
    b.append(label(306, 88, 'RESTRICT'))
    b.append(side_label(680, 296, 'CASCADE', 'left', ACC))
    b.append(side_label(720, 296, 'RESTRICT', 'right'))
    b.append(side_label(1040, 296, 'CASCADE', 'left'))

    t, _ = table(40, R1, 'agencies', [
        ('id', ['PK'], 'uuid'), ('name', ['NN'], 'text'), ('plan', ['NN'], 'text'),
        ('billing_ref', ['UQ'], 'text'), ('created_at', ['NN'], 'timestamptz')])
    b.append(t)
    t, _ = table(400, R1, 'workspaces', [
        ('id', ['PK'], 'uuid'), ('agency_id', ['FK', 'NN'], 'uuid'), ('name', ['NN'], 'text'),
        ('slug', ['UQ', 'NN'], 'text'), ('timezone', ['NN'], 'text'), ('settings', ['NN'], 'jsonb'),
        ('created_at', ['NN'], 'timestamptz')])
    b.append(t)
    t, _ = table(760, R1, 'users', [
        ('id', ['PK'], 'uuid'), ('email', ['UQ', 'NN'], 'citext'), ('name', ['NN'], 'text'),
        ('password_hash', [], 'text'), ('mfa_secret', [], 'bytea'), ('last_login_at', [], 'timestamptz'),
        ('deleted_at', [], 'timestamptz')])
    b.append(t)
    t, _ = table(400, R2, 'memberships', [
        ('id', ['PK'], 'uuid'), ('workspace_id', ['FK', 'NN'], 'uuid'), ('user_id', ['FK', 'NN'], 'uuid'),
        ('role', ['NN'], 'text'), ('created_at', ['NN'], 'timestamptz')],
        indexes=['uq_memberships_ws_user'], focal=True)
    b.append(t)
    t, _ = table(760, R2, 'sessions', [
        ('id', ['PK'], 'text'), ('user_id', ['FK', 'NN'], 'uuid'), ('expires_at', ['NN'], 'timestamptz'),
        ('ip', [], 'inet'), ('user_agent', [], 'text')],
        indexes=['idx_sessions_expires_at'])
    b.append(t)
    b.append(schema_legend(584))

    return page('tenancy', 'Data model · 2 of 4 · Tenancy and identity', 'Tenancy and identity · physical tables',
                'Database schema for tenancy and identity: agencies, workspaces, users, memberships and sessions, with '
                'column-level foreign keys. Deleting a workspace cascades into its memberships; users are soft-deleted, so '
                'memberships restrict user deletion, and sessions cascade when a user row is removed.',
                1080, 648, ''.join(b),
                'Users are soft-deleted (deleted_at), so hard deletes are rare. Sessions live in Postgres in place of Redis and are '
                'swept by a pg-boss job using idx_sessions_expires_at. MFA secrets are encrypted with an AWS KMS data key before they are stored.')


def build_crm():
    b = ['      <!-- FK connectors (drawn before tables) -->\n']
    # projects.contact_id -> contacts.id
    b.append(fk(f'M 400,{rc(R1,1)} H 348 Q 340,{rc(R1,1)} 340,{rc(R1,1)-8} V {rc(R1,0)+8} Q 340,{rc(R1,0)} 332,{rc(R1,0)} H 280'))
    # deals.contact_id -> contacts.id (left side)
    b.append(fk(f'M 40,{rc(R2,1)} H 32 Q 24,{rc(R2,1)} 24,{rc(R2,1)-8} V {rc(R1,0)+8} Q 24,{rc(R1,0)} 32,{rc(R1,0)} H 40'))
    # projects.deal_id -> deals.id
    b.append(fk(f'M 400,{rc(R1,2)} H 368 Q 360,{rc(R1,2)} 360,{rc(R1,2)+8} V {rc(R2,0)-8} Q 360,{rc(R2,0)} 352,{rc(R2,0)} H 280'))
    # portal_access.project_id -> projects.id (focal cascade)
    b.append(fk(f'M 640,{rc(R2,1)} H 672 Q 680,{rc(R2,1)} 680,{rc(R2,1)-8} V {rc(R1,0)+8} Q 680,{rc(R1,0)} 672,{rc(R1,0)} H 640', accent=True))
    # portal_access.portal_user_id -> portal_users.id
    b.append(fk(f'M 640,{rc(R2,2)} H 712 Q 720,{rc(R2,2)} 720,{rc(R2,2)-8} V {rc(R1,0)+8} Q 720,{rc(R1,0)} 728,{rc(R1,0)} H 760'))

    b.append('      <!-- FK labels -->\n')
    b.append(label(306, 88, 'RESTRICT'))
    b.append(side_label(24, 312, 'RESTRICT', 'right'))
    b.append(side_label(360, 312, 'SET NULL', 'left'))
    b.append(side_label(680, 296, 'CASCADE', 'left', ACC))
    b.append(side_label(720, 296, 'CASCADE', 'right'))

    t, _ = table(40, R1, 'contacts', [
        ('id', ['PK'], 'uuid'), ('workspace_id', ['FK', 'NN'], 'uuid'), ('company_id', ['FK'], 'uuid'),
        ('name', ['NN'], 'text'), ('email', [], 'citext'), ('phone', [], 'text'), ('custom', ['NN'], 'jsonb'),
        ('+ 6 more columns',)])
    b.append(t)
    t, _ = table(400, R1, 'projects', [
        ('id', ['PK'], 'uuid'), ('contact_id', ['FK', 'NN'], 'uuid'), ('deal_id', ['FK'], 'uuid'),
        ('name', ['NN'], 'text'), ('status', ['NN'], 'text'), ('progress', ['NN'], 'smallint'),
        ('due_on', [], 'date')])
    b.append(t)
    t, _ = table(760, R1, 'portal_users', [
        ('id', ['PK'], 'uuid'), ('contact_id', ['FK', 'NN'], 'uuid'), ('email', ['UQ', 'NN'], 'citext'),
        ('password_hash', [], 'text'), ('last_login_at', [], 'timestamptz')])
    b.append(t)
    t, _ = table(40, R2, 'deals', [
        ('id', ['PK'], 'uuid'), ('contact_id', ['FK', 'NN'], 'uuid'), ('stage_id', ['FK', 'NN'], 'uuid'),
        ('value_paise', ['NN'], 'bigint'), ('owner_id', ['FK'], 'uuid'), ('status', ['NN'], 'text'),
        ('closed_at', [], 'timestamptz')])
    b.append(t)
    t, _ = table(400, R2, 'portal_access', [
        ('id', ['PK'], 'uuid'), ('project_id', ['FK', 'NN'], 'uuid'), ('portal_user_id', ['FK', 'NN'], 'uuid'),
        ('can_comment', ['NN'], 'boolean')],
        indexes=['uq_portal_access_pair'], focal=True)
    b.append(t)
    b.append(schema_legend(584))

    return page('crm', 'Data model · 3 of 4 · CRM, projects and client portal',
                'CRM, projects and client portal · physical tables',
                'Database schema for contacts, deals, projects, portal users and portal access, with column-level foreign keys. '
                'Deals and projects restrict contact deletion; deleting a deal sets the project deal_id to null; deleting a '
                'project cascades into its portal access grants.',
                1080, 648, ''.join(b),
                'Portal users are a separate table from staff users, with their own sessions, and RLS limits them to the contact and '
                'projects in portal_access. Money is stored as integer paise. Companies, pipelines, stages, milestones and project '
                'tasks follow the same pattern and are left out to stay within five tables.')


def build_inbox():
    b = []
    # BILLING group drawn first
    b.append(f'      <rect x="388" y="44" width="264" height="252" rx="8" fill="{ink(0.02)}" stroke="{ink(0.20)}" stroke-width="0.8" stroke-dasharray="4,4"/>\n')
    b.append(f'      <text x="400" y="58" fill="{MUTED}" font-size="8" font-family="{MONO}" letter-spacing="0.14em">BILLING</text>\n')
    b.append('      <!-- FK connectors (drawn before tables) -->\n')
    # messages.conversation_id -> conversations.id (focal cascade, left side)
    b.append(fk(f'M 40,{rc(R2,1)} H 32 Q 24,{rc(R2,1)} 24,{rc(R2,1)-8} V {rc(R1,0)+8} Q 24,{rc(R1,0)} 32,{rc(R1,0)} H 40', accent=True))
    # workflow_runs.workflow_id -> workflows.id (right side)
    b.append(fk(f'M 1000,{rc(R2,1)} H 1032 Q 1040,{rc(R2,1)} 1040,{rc(R2,1)-8} V {rc(R1,0)+8} Q 1040,{rc(R1,0)} 1032,{rc(R1,0)} H 1000'))
    # workflow_runs.conversation_id -> conversations.id (through the band)
    y2 = rc(R2, 2)
    b.append(fk(f'M 760,{y2} H 732 Q 724,{y2} 724,{y2-8} V 332 Q 724,324 716,324 H 328 Q 320,324 320,316 V {rc(R1,0)+8} Q 320,{rc(R1,0)} 312,{rc(R1,0)} H 280'))

    b.append('      <!-- FK labels -->\n')
    b.append(side_label(24, 304, 'CASCADE', 'right', ACC))
    b.append(side_label(1040, 296, 'RESTRICT', 'left'))
    b.append(label(520, 312, 'SET NULL'))

    t, _ = table(40, R1, 'conversations', [
        ('id', ['PK'], 'uuid'), ('workspace_id', ['FK', 'NN'], 'uuid'), ('contact_id', ['FK', 'NN'], 'uuid'),
        ('channel', ['NN'], 'text'), ('status', ['NN'], 'text'), ('assignee_id', ['FK'], 'uuid'),
        ('last_msg_at', [], 'timestamptz')])
    b.append(t)
    t, _ = table(400, 76, 'invoices', [
        ('id', ['PK'], 'uuid'), ('contact_id', ['FK', 'NN'], 'uuid'), ('number', ['UQ', 'NN'], 'text'),
        ('amount_paise', ['NN'], 'bigint'), ('currency', ['NN'], 'char(3)'), ('status', ['NN'], 'text'),
        ('gateway_ref', ['UQ'], 'text'), ('due_on', [], 'date')])
    b.append(t)
    t, _ = table(760, R1, 'workflows', [
        ('id', ['PK'], 'uuid'), ('workspace_id', ['FK', 'NN'], 'uuid'), ('name', ['NN'], 'text'),
        ('trigger', ['NN'], 'jsonb'), ('graph', ['NN'], 'jsonb'), ('version', ['NN'], 'integer'),
        ('is_active', ['NN'], 'boolean')])
    b.append(t)
    t, _ = table(40, R2, 'messages', [
        ('id', ['PK'], 'uuid'), ('conversation_id', ['FK', 'NN'], 'uuid'), ('direction', ['NN'], 'text'),
        ('body', [], 'text'), ('provider_id', [], 'text'), ('status', ['NN'], 'text'),
        ('sent_at', ['NN'], 'timestamptz')],
        focal=True)
    b.append(t)
    t, _ = table(760, R2, 'workflow_runs', [
        ('id', ['PK'], 'uuid'), ('workflow_id', ['FK', 'NN'], 'uuid'), ('conversation_id', ['FK'], 'uuid'),
        ('status', ['NN'], 'text'), ('step_index', ['NN'], 'integer'), ('started_at', ['NN'], 'timestamptz')],
        indexes=['idx_runs_status_started'])
    b.append(t)
    b.append(schema_legend(584))

    return page('inbox', 'Data model · 4 of 4 · Inbox, automation and billing',
                'Inbox, automation and billing · physical tables',
                'Database schema for conversations, messages, workflows, workflow runs and invoices. Deleting a conversation '
                'cascades into its messages; workflow runs restrict workflow deletion and set conversation_id to null when the '
                'conversation is removed. Invoices sit in a separate billing group and reference contacts.',
                1080, 648, ''.join(b),
                'Messages are range-partitioned by month so old partitions can be detached cheaply; webhook retries are made idempotent '
                'through idempotency_keys, because a unique index on a partitioned table must include sent_at. Workflow runs are executed by pg-boss jobs on the worker. invoices.contact_id '
                'points to contacts in diagram 3, and gateway_ref holds the Razorpay or Stripe id.')


# --------------------------------------------------------------- tech stack

def build_stack():
    layers = [
        ('L6', 'CLIENTS', 'Web app, PWA and mobile app', 'Next.js PWA · Expo iOS + Android · portal', False),
        ('L5', 'EDGE', 'Cloudflare edge', 'CDN · WAF · Turnstile · Tunnel · rate rule', False),
        ('L4', 'APP', 'API and worker on one server', 'NestJS + Fastify · Zod · Drizzle · pg-boss', True),
        ('L3', 'DATA', 'Postgres, files and keys', 'Supabase Mumbai · RLS · R2 · AWS KMS', False),
        ('L2', 'SERVICES', 'Messaging, payments and AI', 'WhatsApp Cloud · SES · Razorpay · Claude', False),
        ('L1', 'INFRA', 'Host, deploy and observe', 'EC2 t4g.medium · Kamal · Sentry · PostHog', False),
    ]
    x0, x1, top, hgt = 120, 960, 80, 64
    b = ['      <rect width="100%" height="100%" fill="url(#dots)" opacity="0.55"/>\n']
    bottom = top + hgt * len(layers)
    b.append(f'      <text x="44" y="68" fill="{MUTED}" font-size="8" font-family="{MONO}" letter-spacing="0.18em">REQUEST</text>\n')
    b.append(f'      <line x1="80" y1="80" x2="80" y2="{bottom - 8}" stroke="{ink(0.30)}" stroke-width="1"/>\n')
    b.append(f'      <polygon points="76,{bottom - 8} 84,{bottom - 8} 80,{bottom}" fill="{MUTED}"/>\n')
    b.append(f'      <text x="48" y="{bottom + 16}" fill="{MUTED}" font-size="8" font-family="{MONO}" letter-spacing="0.18em">METAL</text>\n')
    b.append(f'      <line x1="{x0}" y1="{top}" x2="{x1}" y2="{top}" stroke="{ink(0.12)}" stroke-width="1"/>\n')
    b.append(f'      <line x1="{x0}" y1="{bottom}" x2="{x1}" y2="{bottom}" stroke="{ink(0.12)}" stroke-width="1"/>\n')
    fills = ['#ffffff', PAPER, None, '#ece9e1', PAPER, '#ece9e1']
    for i, (idx, tag, name, sub, focal) in enumerate(layers):
        y = top + hgt * i
        if focal:
            b.append(f'      <rect x="{x0}" y="{y}" width="{x1 - x0}" height="{hgt}" fill="{ACC_TINT}"/>\n')
            b.append(f'      <rect x="{x0}" y="{y}" width="{x1 - x0}" height="{hgt}" fill="none" stroke="{ACC}" stroke-width="1"/>\n')
        else:
            b.append(f'      <rect x="{x0}" y="{y}" width="{x1 - x0}" height="{hgt}" fill="{fills[i]}"/>\n')
            if i < len(layers) - 1 and not layers[i + 1][4]:
                b.append(f'      <line x1="{x0}" y1="{y + hgt}" x2="{x1}" y2="{y + hgt}" stroke="{ink(0.12)}" stroke-width="1"/>\n')
        tc = ACC if focal else MUTED
        fw = ' font-weight="600"' if focal else ''
        b.append(f'      <text x="140" y="{y + 30}" fill="{tc}" font-size="8" font-family="{MONO}" letter-spacing="0.14em"{fw}>{idx}</text>\n')
        b.append(f'      <text x="140" y="{y + 44}" fill="{tc}" font-size="8" font-family="{MONO}" letter-spacing="0.14em">{tag}</text>\n')
        b.append(f'      <text x="240" y="{y + 38}" fill="{INK}" font-size="16" font-weight="600" font-family="{SANS}">{name}</text>\n')
        b.append(f'      <text x="940" y="{y + 38}" fill="{tc}" font-size="10" font-family="{MONO}" text-anchor="end" letter-spacing="0.04em">{sub}</text>\n')

    cy = bottom + 48
    b.append(f'      <text x="{x0}" y="{cy}" fill="{MUTED}" font-size="8" font-family="{MONO}" letter-spacing="0.18em">FOCAL LAYER</text>\n')
    b.append(f'      <text x="240" y="{cy}" fill="{MUTED}" font-size="14" font-family="\'Instrument Serif\', serif" font-style="italic">'
             'One t4g.medium runs the API, the worker and the in-process cache; add servers only when a scaling trigger fires.</text>\n')
    b.append(f'      <text x="{x0}" y="{cy + 24}" fill="{MUTED}" font-size="8" font-family="{MONO}" letter-spacing="0.18em">SHARED CODE</text>\n')
    b.append(f'      <text x="240" y="{cy + 24}" fill="{MUTED}" font-size="10" font-family="{MONO}">'
             'TypeScript monorepo: web, Expo app and API share packages/db, packages/schemas (Zod) and packages/api-client</text>\n')

    return page('stack', 'Tech stack · Web, PWA and mobile app', 'C2B CRM · tech stack, top to bottom',
                'Layer stack of the C2B CRM technology, from clients to infrastructure: a Next.js web app and PWA plus an Expo '
                'mobile app; Cloudflare at the edge; a NestJS API and worker on one server as the focal layer; Supabase Postgres, '
                'R2 and KMS for data; WhatsApp, SES, Razorpay and Claude as services; and EC2 with Kamal, Sentry and PostHog for hosting.',
                1000, bottom + 96, ''.join(b),
                'The mobile app is Expo (React Native) and calls the same REST API as the web app, so no extra backend is needed. '
                'Web ships first as an installable PWA; the store apps follow once the API is stable. '
                'Scale-out steps, such as a second app server or Redis/Valkey, are in Doc 5 section 12.')


if __name__ == '__main__':
    files = {
        '01-data-model-overview.html': build_overview(),
        '02-schema-tenancy-identity.html': build_tenancy(),
        '03-schema-crm-projects-portal.html': build_crm(),
        '04-schema-inbox-automation-billing.html': build_inbox(),
        '05-tech-stack.html': build_stack(),
    }
    for name, html in files.items():
        (OUT / name).write_text(html, encoding='utf-8', newline='\n')
        print('wrote', OUT / name)

    # Inline the SVGs into the PDF source (Document 6) between its markers.
    import re
    doc = OUT.parent / 'src' / 'crm-data-model.html'
    if doc.exists():
        text = doc.read_text(encoding='utf-8')
        for name, html in files.items():
            key = name[:2]
            svg = re.search(r'<svg .*?</svg>', html, re.S).group(0)
            pat = re.compile(rf'(<!-- svg:{key} -->).*?(<!-- /svg:{key} -->)', re.S)
            text, n = pat.subn(lambda m: m.group(1) + '\n' + svg + '\n' + m.group(2), text)
            if n != 1:
                raise SystemExit(f'marker svg:{key} found {n} times in {doc.name}')
        doc.write_text(text, encoding='utf-8', newline='\n')
        print('updated', doc)
