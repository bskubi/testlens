/* The adapters, one per language (or test framework). An adapter is an object with:

     id, label, languages: [VS Code language ids it serves]
     index({folder, out, log, token})                  run every test, write the index JSON to `out`
     trace({folder, index, file, start, end, tests, limits: {maxCalls, maxSteps}, out, log, token})
                                                       run `tests`, write the trace JSON to `out`
     runInTerminal({folder, index, tests})             run the tests where their output can be read
     debugConfig({folder, index, tests})               a launch configuration debugging them
     locate(index, testId)                             {file, line} where the test is defined, or null
     outcomes({folder, file, text, log})               optional: the outcomes of each function of the text
                                                       ({functions: [{name, def, start, end, outcomes}]})

   The two JSON formats are described in README.md; the core reads nothing else. Adding a language is adding an
   object here. */
"use strict";
var ADAPTERS = [require("./python/adapter")];

function forLanguage(languageId) {
  for (var i = 0; i < ADAPTERS.length; i++) if (ADAPTERS[i].languages.indexOf(languageId) >= 0) return ADAPTERS[i];
  return null;
}

module.exports = { all: ADAPTERS, forLanguage: forLanguage };
