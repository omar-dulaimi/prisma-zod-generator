import { DMMF } from '@prisma/generator-helper';
import Transformer from '../transformer';

const isAggregateOutputType = (name: string) =>
  /(?:Count|Avg|Sum|Min|Max)AggregateOutputType$/.test(name);

/**
 * Extract model name from aggregate type name
 * Examples: UserCountAggregateOutputType -> User, PostAvgAggregateOutputType -> Post
 */
function extractModelNameFromAggregateType(typeName: string): string {
  return typeName.replace(/(Count|Avg|Sum|Min|Max)Aggregate(?:Input|Output|OutputType)?$/, '');
}

export function addMissingInputObjectTypesForAggregate(
  inputObjectTypes: DMMF.InputType[],
  outputObjectTypes: DMMF.OutputType[],
) {
  const aggregateOutputTypes = outputObjectTypes.filter(({ name }) => isAggregateOutputType(name));

  for (const aggregateOutputType of aggregateOutputTypes) {
    const name = aggregateOutputType.name.replace(/(?:OutputType|Output)$/, '');

    // Extract model name from aggregate type name
    const modelName = extractModelNameFromAggregateType(name);

    // Types that no enabled operation needs are left out with the other object schemas
    if (!Transformer.isModelEnabled(modelName)) {
      continue;
    }

    // Filter fields based on field-level filtering for result variant
    const filteredFields = aggregateOutputType.fields.filter((field) => {
      return Transformer.isFieldEnabled(field.name, modelName, 'result');
    });

    // Only add the input type if there are enabled fields
    if (filteredFields.length > 0) {
      inputObjectTypes.push({
        constraints: { maxNumFields: null, minNumFields: null },
        name: `${name}Input`,
        fields: filteredFields.map((field) => ({
          name: field.name,
          isNullable: false,
          isRequired: false,
          isParameterizable: false,
          inputTypes: [
            {
              isList: false,
              type: 'True',
              location: 'scalar',
            },
          ],
        })),
      });
    }
  }
}
