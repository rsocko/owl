def test_correspondent_category_tag_settings_save_curated_ids_and_allow_all(client, mock_paperless):
    mock_paperless.list_tags.return_value = [
        {"id": 1, "name": "Inbox"},
        {"id": 2, "name": "Medical"},
    ]

    saved = client.put("/api/correspondent-category-tags", json={"tag_ids": [2]})
    assert saved.status_code == 200
    assert saved.json()["tag_ids"] == [2]

    loaded = client.get("/api/correspondent-category-tags")
    assert loaded.status_code == 200
    assert loaded.json()["tag_ids"] == [2]
    assert loaded.json()["available"] is True

    all_tags = client.put("/api/correspondent-category-tags", json={"tag_ids": []})
    assert all_tags.status_code == 200
    assert all_tags.json()["tag_ids"] == []
    assert (
        client.put("/api/correspondent-category-tags", json={"tag_ids": [2, 2]}).status_code == 422
    )
    assert client.put("/api/correspondent-category-tags", json={"tag_ids": [99]}).status_code == 422


def test_unavailable_paperless_does_not_discard_saved_category_tag_choices(client, mock_paperless):
    mock_paperless.list_tags.return_value = [{"id": 2, "name": "Medical"}]
    assert client.put("/api/correspondent-category-tags", json={"tag_ids": [2]}).status_code == 200

    mock_paperless.list_tags.side_effect = RuntimeError("offline")
    loaded = client.get("/api/correspondent-category-tags")
    assert loaded.status_code == 200
    assert loaded.json()["tag_ids"] == [2]
    assert loaded.json()["tags"] == []
    assert loaded.json()["available"] is False
