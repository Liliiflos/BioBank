"""Read projection regression on an isolated in-memory database."""
from sqlalchemy import create_engine
from sqlalchemy.orm import Session
from mathbank import database as db
from mathbank.bio_analysis import paper_coverage, paper_index, subject_overview
from mathbank.bio_taxonomy import primary_topic_ids


def verify():
    engine = create_engine("sqlite://")
    db.Base.metadata.create_all(engine)
    primary = sorted(primary_topic_ids())[0]
    with Session(engine) as session:
        assert paper_index(session, dashboard=True) == dict(original_count=0, saved_count=0, papers=[])
        session.add(db.Paper(id=3, title='组卷'))
        session.flush()
        assert paper_index(session, dashboard=True)["papers"][0]["key"] == "saved:3"
        session.add_all([
            db.BioSourcePaper(id='src', title='卷', source='测试', expected_count=1, digest='a', package=b''),
            db.Question(id=11, content='x', question_type='mtf'),
            db.Question(id=12, content='y', question_type='experimental')])
        session.flush()
        session.add(db.BioQuestionGroup(id=9, paper_id='src', material_id='m', title='g', expected_count=1))
        session.flush()
        session.add_all([
            db.PaperQuestion(paper_id=3, question_id=11, score=3, order_index=1),
            db.PaperQuestion(paper_id=3, question_id=12, score=7, order_index=2),
            db.BioQuestionOrigin(question_id=11, paper_id='src', number='16', position=1, score=2),
            db.BioQuestionProfile(question_id=11, group_id=9, has_visual=True, difficulty_estimate={"level":"hard"}),
            db.BioQuestionTopic(question_id=11, topic_id=primary, role="primary", position=1)])
        session.flush()
        assert len(paper_index(session)['papers']) == 2
        assert paper_index(session, dashboard=True) == dict(original_count=1, saved_count=1, papers=[
            dict(key="source:src", kind="source", title="卷", year=None, count=1)])
        session.commit()
        assert sum(subject_overview(session)["counts"].values()) == 1
        session.add(db.BioQuestionTopic(question_id=12, topic_id=primary, role="primary", position=1))
        session.commit()
        assert sum(subject_overview(session)["counts"].values()) == 2
        session.query(db.BioQuestionTopic).filter_by(question_id=12).delete()
        session.commit()
        assert sum(subject_overview(session)["counts"].values()) == 1
        result = paper_coverage(['source:src', 'saved:3'], [12,11,11], db=session)['papers']
        origin, = result['source:src']
        assert origin == dict(id=11, number='16', score=2, difficulty='hard', question_type='mtf', group=9,
                              visual=True, topics=[dict(id=primary, role='primary')])
        assert result['saved:3'][0] == dict(origin, number='1', score=3)
        assert result['saved:3'][1]['question_type'] == 'experimental'
        assert result['saved:3'][1]['difficulty'] == 'unrated'
        assert [q['id'] for q in result['cart']] == [12,11]
        assert result['cart'][1] == dict(origin, number='2', score=None)
        print("Analysis projection passed: origin, saved, cart, shared material, figure, score, type and difficulty.")


if __name__ == '__main__':
    verify()
