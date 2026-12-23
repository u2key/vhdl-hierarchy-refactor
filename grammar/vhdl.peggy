// Structural VHDL grammar (VHDL-93/2002/2008 subset) for hierarchy refactoring.
//
// Design units, entity headers (generic/port interface lists), architecture
// declarations (signals, constants, components) and concurrent statements
// (component/entity instantiations with their association lists) are parsed
// precisely.  Everything that does not matter for hierarchy editing
// (expressions, sequential statements, subprogram bodies, ...) is consumed as
// balanced token soup.  Every node carries {start, end} character offsets;
// note that `end` may include trailing whitespace/comments (the JS side
// tightens spans with the lexer when exact boundaries are needed).

{
  function loc() { const l = location(); return { start: l.start.offset, end: l.end.offset }; }
}

DesignFile
  = _ units:DesignUnit* { return { units }; }

DesignUnit
  = ContextDecl
  / ContextItem
  / EntityDecl
  / ArchBody
  / PackageBody
  / PackageInst
  / PackageDecl
  / ConfigDecl

// ---------------------------------------------------------------- context
ContextItem
  = LIBRARY names:IdList SEMI { return { kind: 'library', names, ...loc() }; }
  / USE Soup SEMI { return { kind: 'use', ...loc() }; }
  / CONTEXT Soup SEMI { return { kind: 'contextref', ...loc() }; }

ContextDecl
  = CONTEXT name:Ident IS ContextItem* END CONTEXT? Ident? SEMI
    { return { kind: 'context', name, ...loc() }; }

// ---------------------------------------------------------------- entity
EntityDecl
  = ENTITY name:Ident IS generics:GenericClause? ports:PortClause? decls:DeclItem*
    (BEGIN ConcStmt*)? END ENTITY? Ident? SEMI
    { return { kind: 'entity', name, generics, ports, decls, ...loc() }; }

GenericClause
  = kw:GENERIC open:LPAREN list:InterfaceList close:RPAREN semi:SEMI
    { return { kind: 'generic-clause', kw, open, close, semi, list, ...loc() }; }

PortClause
  = kw:PORT open:LPAREN list:InterfaceList close:RPAREN semi:SEMI
    { return { kind: 'port-clause', kw, open, close, semi, list, ...loc() }; }

InterfaceList
  = first:InterfaceElem rest:(SEMI e:InterfaceElem { return e; })* { return [first, ...rest]; }

InterfaceElem
  = cls:InterfaceClass? names:IdList colon:COLON mode:Mode? subtype:IfaceSubtype
    dflt:(VARASSIGN e:IfaceExpr { return e; })?
    { return { kind: 'iface', cls, names, colon, mode, subtype, default: dflt, ...loc() }; }
  / IfaceExpr { return { kind: 'iface-other', ...loc() }; }

InterfaceClass
  = SIGNAL / CONSTANT / VARIABLE / FILE

Mode
  = m:(INOUT / IN / OUT / BUFFER / LINKAGE) { return { mode: m, ...loc() }; }

IfaceSubtype
  = (ParenGroup / !SEMI !RPAREN !VARASSIGN Tok)+ { return loc(); }

IfaceExpr
  = (ParenGroup / !SEMI !RPAREN Tok)+ { return loc(); }

// ---------------------------------------------------------------- architecture
ArchBody
  = ARCHITECTURE name:Ident OF entity:Ident IS decls:DeclItem* begin:BEGIN
    stmts:ConcStmt* endKw:END ARCHITECTURE? Ident? SEMI
    { return { kind: 'architecture', name, entity, decls, begin, stmts, endKw, ...loc() }; }

// ---------------------------------------------------------------- packages / configurations
PackageDecl
  = PACKAGE name:Ident IS decls:DeclItem* END PACKAGE? Ident? SEMI
    { return { kind: 'package', name, decls, ...loc() }; }

PackageInst
  = PACKAGE name:Ident IS NEW Soup SEMI
    { return { kind: 'package-inst', name, ...loc() }; }

PackageBody
  = PACKAGE BODY name:Ident IS DeclItem* END (PACKAGE BODY)? Ident? SEMI
    { return { kind: 'package-body', name, ...loc() }; }

ConfigDecl
  = CONFIGURATION name:Ident OF entity:Ident IS (ForBlock / !END !FOR (ParenGroup / !SEMI Tok)+ SEMI)*
    END CONFIGURATION? Ident? SEMI
    { return { kind: 'configuration', name, entity, ...loc() }; }

ForBlock
  = FOR (ForBlock / ParenGroup / !END !FOR Tok)* END FOR SEMI

// ---------------------------------------------------------------- declarations
DeclItem
  = SignalDecl
  / ConstantDecl
  / ComponentDecl
  / SubprogramBody
  / TypeDeclBlock
  / OtherDecl

SignalDecl
  = SIGNAL names:IdList COLON subtype:DeclSubtype dflt:(VARASSIGN e:DeclExpr { return e; })? semi:SEMI
    { return { kind: 'signal', names, subtype, default: dflt, semi, ...loc() }; }

ConstantDecl
  = CONSTANT names:IdList COLON subtype:DeclSubtype dflt:(VARASSIGN e:DeclExpr { return e; })? semi:SEMI
    { return { kind: 'constant', names, subtype, default: dflt, semi, ...loc() }; }

DeclSubtype
  = (ParenGroup / !SEMI !VARASSIGN Tok)+ { return loc(); }

DeclExpr
  = (ParenGroup / !SEMI Tok)+ { return loc(); }

ComponentDecl
  = COMPONENT name:Ident IS? generics:GenericClause? ports:PortClause? END COMPONENT Ident? SEMI
    { return { kind: 'component', name, generics, ports, ...loc() }; }

SubprogramBody
  = (PURE / IMPURE)? (FUNCTION / PROCEDURE) Designator ParenGroup? (RETURN Name)? IS !NEW
    DeclItem* BEGIN SeqStmt* END (FUNCTION / PROCEDURE)? Designator? SEMI
    { return { kind: 'subprogram', ...loc() }; }

Designator
  = Ident / StringLit _

TypeDeclBlock
  = TYPE name:Ident IS RECORD (ParenGroup / !END Tok)* END RECORD Ident? SEMI
    { return { kind: 'type', name, ...loc() }; }
  / TYPE name:Ident IS PROTECTED BODY? DeclItem* END PROTECTED BODY? Ident? SEMI
    { return { kind: 'type', name, ...loc() }; }
  / TYPE name:Ident IS RANGE (ParenGroup / !UNITS !SEMI Tok)+ UNITS (!END Tok)* END UNITS Ident? SEMI
    { return { kind: 'type', name, ...loc() }; }

OtherDecl
  = !BEGIN !END Tok (ParenGroup / !SEMI !BEGIN !END Tok)* SEMI
    { return { kind: 'decl', ...loc() }; }

// ---------------------------------------------------------------- concurrent statements
ConcStmt
  = ProcessStmt
  / BlockStmt
  / GenerateStmt
  / InstStmt
  / OtherConc

ProcessStmt
  = label:(l:Ident COLON { return l; })? POSTPONED? PROCESS ParenGroup? IS? DeclItem* BEGIN SeqStmt*
    END POSTPONED? PROCESS Ident? SEMI
    { return { kind: 'process', label, ...loc() }; }

BlockStmt
  = label:Ident COLON BLOCK ParenGroup? IS? DeclItem* BEGIN stmts:ConcStmt* END BLOCK Ident? SEMI
    { return { kind: 'block', label, stmts, ...loc() }; }

GenerateStmt
  = label:Ident COLON FOR (ParenGroup / !GENERATE Tok)+ GENERATE body:GenBody END GENERATE Ident? SEMI
    { return { kind: 'generate', label, bodies: [body], ...loc() }; }
  / label:Ident COLON IF AltLabel? (ParenGroup / !GENERATE Tok)+ GENERATE first:GenBody
    rest:( ELSIF AltLabel? (ParenGroup / !GENERATE Tok)+ GENERATE b:GenBody { return b; }
         / ELSE AltLabel? GENERATE b:GenBody { return b; } )*
    END GENERATE Ident? SEMI
    { return { kind: 'generate', label, bodies: [first, ...rest], ...loc() }; }
  / label:Ident COLON CASE (ParenGroup / !GENERATE Tok)+ GENERATE
    alts:(WHEN AltLabel? (ParenGroup / !ARROW Tok)+ ARROW b:GenBody { return b; })+
    END GENERATE Ident? SEMI
    { return { kind: 'generate', label, bodies: alts, ...loc() }; }

AltLabel
  = Ident COLON

GenBody
  = (DeclItem* BEGIN)? stmts:ConcStmt* (END !GENERATE Ident? SEMI)?
    { return { stmts }; }

InstStmt
  = label:Ident COLON unit:InstUnit generic_map:GenericMap? port_map:PortMap?
    &{ return unit.explicit || generic_map || port_map; } semi:SEMI
    { return { kind: 'instance', label, unit, generic_map, port_map, semi, ...loc() }; }

InstUnit
  = COMPONENT name:Name { return { kind: 'component', name, explicit: true, ...loc() }; }
  / ENTITY name:Name arch:(LPAREN i:Ident RPAREN { return i; })?
    { return { kind: 'entity', name, arch, explicit: true, ...loc() }; }
  / CONFIGURATION name:Name { return { kind: 'configuration', name, explicit: true, ...loc() }; }
  / name:Name { return { kind: 'component', name, explicit: false, ...loc() }; }

GenericMap
  = GENERIC MAP list:AssocList { return { kind: 'generic-map', list, ...loc() }; }

PortMap
  = PORT MAP list:AssocList { return { kind: 'port-map', list, ...loc() }; }

AssocList
  = open:LPAREN first:Assoc rest:(COMMA a:Assoc { return a; })* close:RPAREN
    { return { open, close, elems: [first, ...rest] }; }

Assoc
  = formal:(f:Formal ARROW { return f; })? actual:Actual
    { return { formal, actual, ...loc() }; }

Formal
  = (ParenGroup / !ARROW !COMMA !RPAREN Tok)+ { return loc(); }

Actual
  = (ParenGroup / !COMMA !RPAREN Tok)+ { return loc(); }

OtherConc
  = label:(l:Ident COLON { return l; })? !END !ELSIF !ELSE !WHEN !BEGIN
    (ParenGroup / !SEMI !PROCESS !BLOCK !GENERATE !BEGIN !END Tok)+ SEMI
    { return { kind: 'stmt', label, ...loc() }; }

// ---------------------------------------------------------------- sequential statements (skipped structurally)
SeqStmt
  = IfStmt / CaseStmt / LoopStmt / SimpleSeq

SeqLabel
  = Ident COLON

IfStmt
  = SeqLabel? IF (ParenGroup / !THEN Tok)+ THEN SeqStmt*
    (ELSIF (ParenGroup / !THEN Tok)+ THEN SeqStmt*)*
    (ELSE SeqStmt*)? END IF Ident? SEMI

CaseStmt
  = SeqLabel? CASE ("?" _)? (ParenGroup / !IS Tok)+ IS
    (WHEN (ParenGroup / !ARROW Tok)+ ARROW SeqStmt*)+ END CASE ("?" _)? Ident? SEMI

LoopStmt
  = SeqLabel? ((WHILE / FOR) (ParenGroup / !LOOP Tok)+)? LOOP SeqStmt* END LOOP Ident? SEMI

SimpleSeq
  = !END !ELSIF !ELSE !WHEN SeqLabel? !IF !CASE !LOOP !WHILE !FOR (ParenGroup / !SEMI !END Tok)+ SEMI

// ---------------------------------------------------------------- generic token soup
Soup
  = (ParenGroup / !SEMI !BEGIN !END Tok)+

ParenGroup
  = "(" _ (ParenGroup / !")" Tok)* ")" _

Name
  = first:Ident rest:(DOT i:Ident { return i; })*
    { return { parts: [first, ...rest], text: text().trim(), ...loc() }; }

IdList
  = first:Ident rest:(COMMA i:Ident { return i; })* { return [first, ...rest]; }

Ident
  = !Keyword i:IdentCore _ { return i; }

IdentCore
  = [A-Za-z] [A-Za-z0-9_]* { const t = text(); return { name: t, lower: t.toLowerCase(), ...loc() }; }
  / "\\" ([^\\\n] / "\\\\")* "\\" { const t = text(); return { name: t, lower: t, ...loc() }; }

Tok
  = (StringLit / BitStrLit / CharLit / Number / AnyWord / ExtIdent / Op) _

StringLit
  = "\"" ([^"\n] / "\"\"")* "\""

BitStrLit
  = [0-9]* ("ub"i / "uo"i / "ux"i / "sb"i / "so"i / "sx"i / "b"i / "o"i / "x"i / "d"i) "\"" [^"\n]* "\""

CharLit
  = "'" . "'"

Number
  = [0-9] [0-9_]* ("#" [0-9A-Fa-f_.]+ "#")? ("." [0-9] [0-9_]*)? ([eE] [+-]? [0-9]+)?

AnyWord
  = [A-Za-z] [A-Za-z0-9_]*

ExtIdent
  = "\\" ([^\\\n] / "\\\\")* "\\"

Op
  = "<=>" / "?/=" / "?<=" / "?>=" / "**" / "=>" / ":=" / "/=" / ">=" / "<=" / "<>" / "??" / "?="
  / "?<" / "?>" / "<<" / ">>" / [&'()*+,\-./:;<=>|\[\]?@^`!]

// ---------------------------------------------------------------- whitespace / comments
_
  = (Whitespace / LineComment / BlockComment)*

Whitespace
  = [ \t\r\n\f\v]+

LineComment
  = "--" [^\n]*

BlockComment
  = "/*" (!"*/" .)* "*/"

IdChar
  = [A-Za-z0-9_]

// ---------------------------------------------------------------- punctuation
SEMI      = ";" _ { return location().start.offset; }
COLON     = ":" !"=" _ { return location().start.offset; }
COMMA     = "," _ { return location().start.offset; }
DOT       = "." _
LPAREN    = "(" _ { return location().start.offset; }
RPAREN    = ")" _ { return location().start.offset; }
ARROW     = "=>" _ { return location().start.offset; }
VARASSIGN = ":=" _ { return location().start.offset; }

// ---------------------------------------------------------------- keywords
Keyword
  = ( "abs"i / "access"i / "after"i / "alias"i / "all"i / "and"i / "architecture"i / "array"i
    / "assert"i / "assume"i / "attribute"i / "begin"i / "block"i / "body"i / "buffer"i / "bus"i
    / "case"i / "component"i / "configuration"i / "constant"i / "context"i / "cover"i / "default"i
    / "disconnect"i / "downto"i / "else"i / "elsif"i / "end"i / "entity"i / "exit"i / "fairness"i
    / "file"i / "for"i / "force"i / "function"i / "generate"i / "generic"i / "group"i / "guarded"i
    / "if"i / "impure"i / "in"i / "inertial"i / "inout"i / "is"i / "label"i / "library"i
    / "linkage"i / "literal"i / "loop"i / "map"i / "mod"i / "nand"i / "new"i / "next"i / "nor"i
    / "not"i / "null"i / "of"i / "on"i / "open"i / "or"i / "others"i / "out"i / "package"i
    / "parameter"i / "port"i / "postponed"i / "procedure"i / "process"i / "property"i
    / "protected"i / "pure"i / "range"i / "record"i / "register"i / "reject"i / "release"i
    / "rem"i / "report"i / "restrict"i / "return"i / "rol"i / "ror"i / "select"i / "sequence"i
    / "severity"i / "shared"i / "signal"i / "sla"i / "sll"i / "sra"i / "srl"i / "strong"i
    / "subtype"i / "then"i / "to"i / "transport"i / "type"i / "unaffected"i / "units"i / "until"i
    / "use"i / "variable"i / "vmode"i / "vprop"i / "vunit"i / "wait"i / "when"i / "while"i
    / "with"i / "xnor"i / "xor"i ) !IdChar

ARCHITECTURE  = "architecture"i  !IdChar _
BEGIN         = "begin"i         !IdChar _ { return location().start.offset; }
BLOCK         = "block"i         !IdChar _
BODY          = "body"i          !IdChar _
BUFFER        = "buffer"i        !IdChar _ { return 'buffer'; }
CASE          = "case"i          !IdChar _
COMPONENT     = "component"i     !IdChar _
CONFIGURATION = "configuration"i !IdChar _
CONSTANT      = "constant"i      !IdChar _ { return 'constant'; }
CONTEXT       = "context"i       !IdChar _
ELSE          = "else"i          !IdChar _
ELSIF         = "elsif"i         !IdChar _
END           = "end"i           !IdChar _ { return location().start.offset; }
ENTITY        = "entity"i        !IdChar _
FILE          = "file"i          !IdChar _ { return 'file'; }
FOR           = "for"i           !IdChar _
FUNCTION      = "function"i      !IdChar _
GENERATE      = "generate"i      !IdChar _
GENERIC       = "generic"i       !IdChar _ { return location().start.offset; }
IF            = "if"i            !IdChar _
IMPURE        = "impure"i        !IdChar _
IN            = "in"i            !IdChar _ { return 'in'; }
INOUT         = "inout"i         !IdChar _ { return 'inout'; }
IS            = "is"i            !IdChar _
LIBRARY       = "library"i       !IdChar _
LINKAGE       = "linkage"i       !IdChar _ { return 'linkage'; }
LOOP          = "loop"i          !IdChar _
MAP           = "map"i           !IdChar _
NEW           = "new"i           !IdChar _
OF            = "of"i            !IdChar _
OUT           = "out"i           !IdChar _ { return 'out'; }
PACKAGE       = "package"i       !IdChar _
PORT          = "port"i          !IdChar _ { return location().start.offset; }
POSTPONED     = "postponed"i     !IdChar _
PROCEDURE     = "procedure"i     !IdChar _
PROCESS       = "process"i       !IdChar _
PROTECTED     = "protected"i     !IdChar _
PURE          = "pure"i          !IdChar _
RANGE         = "range"i         !IdChar _
RECORD        = "record"i        !IdChar _
RETURN        = "return"i        !IdChar _
SIGNAL        = "signal"i        !IdChar _ { return 'signal'; }
THEN          = "then"i          !IdChar _
TYPE          = "type"i          !IdChar _
UNITS         = "units"i         !IdChar _
USE           = "use"i           !IdChar _
VARIABLE      = "variable"i      !IdChar _ { return 'variable'; }
WHEN          = "when"i          !IdChar _
WHILE         = "while"i         !IdChar _
