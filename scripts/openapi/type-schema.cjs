const ts = require('typescript');
const { getMetadataStorage } = require('class-validator');

const F = ts.TypeFlags;
const ref = (name) => ({ $ref: '#/components/schemas/' + name });
const isOmitted = (type) => Boolean(type.flags & (F.Undefined | F.Never | F.Void));

// Inferred return types include anonymous objects, nullable unions and
// intersections. Preserve the actual wire field names, including snake_case.
function createSchemaWriter(checker, schemas) {
  const definitions = new Map();

  function schema(type) {
    const symbol = type.getSymbol();
    const name = symbol?.getName();
    if ((type.flags & F.Object) && name && !name.startsWith('__') &&
        !['Array', 'ReadonlyArray', 'Date'].includes(name) && symbol.declarations?.some(
          (decl) => ts.isInterfaceDeclaration(decl) || ts.isClassDeclaration(decl),
        )) {
      // V1 threads and V2 chats have distinct ChatMessageRecord definitions.
      const filename = symbol.declarations[0].getSourceFile().fileName;
      let key = name;
      if (filename.includes('/chat-threads/') && name === 'ChatMessageRecord') key = 'ThreadMessageRecord';
      if (filename.includes('/admin-insights/') && name === 'ListChatLogsDto') key = 'AdminListChatLogsDto';
      if (definitions.has(key)) {
        if (definitions.get(key) !== type) throw Error('Duplicate schema name: ' + key);
      } else {
        definitions.set(key, type);
        schemas[key] = object(type);
      }
      return ref(key);
    }
    if (type.flags & (F.Any | F.Unknown)) return {};
    if (type.flags & F.Boolean) return { type: 'boolean' };
    if (type.flags & F.BooleanLiteral) return { type: 'boolean', const: checker.typeToString(type) === 'true' };
    if (type.isLiteral()) return { type: typeof type.value, const: type.value };
    if (type.flags & F.String) return { type: 'string' };
    if (type.flags & F.Number) return { type: 'number' };
    if (type.flags & F.Null) return { type: 'null' };
    if (type.isUnion()) {
      const variants = type.types.filter((t) => !isOmitted(t));
      if (variants.length === 1) return schema(variants[0]);
      if (variants.every((t) => t.isStringLiteral())) {
        return { type: 'string', enum: variants.map((t) => t.value) };
      }
      if (variants.length === 2 && variants.every((t) => t.flags & F.BooleanLiteral)) {
        return { type: 'boolean' };
      }
      return { anyOf: variants.map(schema) };
    }
    if (checker.isArrayType(type)) return { type: 'array', items: schema(checker.getTypeArguments(type)[0]) };
    if (name === 'Date') return { type: 'string', format: 'date-time' };
    if (type.isIntersection() || type.flags & F.Object) return object(type);
    throw Error('Unmapped wire type: ' + checker.typeToString(type));
  }

  function object(type) {
    const properties = {};
    const required = [];
    for (const prop of checker.getPropertiesOfType(type)) {
      const field = prop.getName();
      const fieldType = checker.getTypeOfSymbol(prop);
      if (isOmitted(fieldType)) continue;
      if (!(prop.flags & ts.SymbolFlags.Optional) && !fieldType.types?.some(isOmitted)) required.push(field);
      properties[field] = schema(fieldType);
    }
    const index = type.getStringIndexType();
    const result = { type: 'object' };
    if (Object.keys(properties).length) result.properties = properties;
    if (required.length) result.required = required;
    if (index) result.additionalProperties = schema(index);
    if (type.getSymbol()?.name.endsWith('Dto')) {
      result.additionalProperties = false;
      const decl = type.getSymbol().declarations[0];
      const dto = require(decl.getSourceFile().fileName)[type.getSymbol().name];
      if (dto) applyValidation(dto, properties);
    }
    return result;
  }
  return schema;
}

function applyValidation(dto, properties) {
  const rules = getMetadataStorage().getTargetValidationMetadatas(dto, undefined, false, false);
  for (const { propertyName, name, constraints = [] } of rules) {
    const field = properties[propertyName];
    if (!field) throw Error('Missing DTO property: ' + dto.name + '.' + propertyName);
    const [first, second] = constraints;
    switch (name) {
      case 'isLength': Object.assign(field, { minLength: first, maxLength: second }); break;
      case 'isInt': field.type = 'integer'; break;
      case 'min': field.minimum = first; break;
      case 'max': field.maximum = first; break;
      case 'arrayMaxSize': field.maxItems = first; break;
      case 'matches': field.pattern = first.source; break;
      case 'isUuid': field.format = 'uuid'; break;
      case 'isUrl': field.format = 'uri'; break;
      case 'isIn': field.enum = [...first]; break;
    }
  }
}

module.exports = { createSchemaWriter, ref };
