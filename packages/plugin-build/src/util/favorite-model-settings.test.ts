import {defaultSettings} from '@agent-storm/common';
import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {buildPluginId} from '../build-api.js';
import {readFavoriteModels, writeFavoriteModel} from './favorite-model-settings.js';

describe(writeFavoriteModel.name, () => {
    it('adds and removes stars without touching other favorites', () => {
        const starred = writeFavoriteModel({
            settings: writeFavoriteModel({
                settings: defaultSettings,
                rowKey: 'claude/opus',
                isFavorite: true,
            }),
            rowKey: 'codex/gpt-5',
            isFavorite: true,
        });
        assert.deepEquals(readFavoriteModels(starred), [
            'claude/opus',
            'codex/gpt-5',
        ]);
        assert.deepEquals(
            readFavoriteModels(
                writeFavoriteModel({
                    settings: starred,
                    rowKey: 'claude/opus',
                    isFavorite: false,
                }),
            ),
            [
                'codex/gpt-5',
            ],
        );
    });
    it('stars a model only once', () => {
        const starred = writeFavoriteModel({
            settings: defaultSettings,
            rowKey: 'claude/opus',
            isFavorite: true,
        });
        assert.deepEquals(
            readFavoriteModels(
                writeFavoriteModel({
                    settings: starred,
                    rowKey: 'claude/opus',
                    isFavorite: true,
                }),
            ),
            [
                'claude/opus',
            ],
        );
    });
});

describe(readFavoriteModels.name, () => {
    it('reads nothing from missing or malformed settings', () => {
        assert.isEmpty(readFavoriteModels(undefined));
        assert.isEmpty(
            readFavoriteModels({
                accountPluginSettings: {
                    [`${buildPluginId}:favorite-models`]: {
                        rowKeys: 'claude/opus',
                    },
                },
            }),
        );
    });
});
