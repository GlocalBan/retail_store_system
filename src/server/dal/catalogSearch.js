'use strict';
const { escapeLikePattern } = require('./pgCodecs');

// Column names come only from fixed repository projections.
function literalSearch(columns, search, params, engine = 'sqlite') {
  const pattern = '%' + escapeLikePattern(search.trim().toLowerCase()) + '%';
  return (
    '(' +
    columns
      .map((column) => {
        params.push(pattern);
        return engine === 'postgres'
          ? column + ' ILIKE $' + params.length + " ESCAPE '\\'"
          : 'rf_lower(' + column + ") LIKE ? ESCAPE '\\'";
      })
      .join(' OR ') +
    ')'
  );
}

module.exports = { literalSearch };
